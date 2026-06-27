class JetBrainsTransformer {
  // Partially from claude-code-router/packages/core/src/transformer/anthropic.transformer.ts
  name = "jetbrains";
  
  constructor(options = {}) {
    this.options = options;
  }
  
  async transformRequestIn(request, provider) {
    const token = await this._getToken(this.options.token, this.options.license);
    
    const originalBody = request;

    const systemMessages = originalBody.messages.filter(m => m.role === 'system');
    const nonSystemMessages = originalBody.messages.filter(m => m.role !== 'system');

    const system = systemMessages.flatMap(m =>
      Array.isArray(m.content)
        ? m.content
        : [{ type: 'text', text: m.content }]
    );

    const body = {
      messages: nonSystemMessages,
      ...(system.length > 0 && { system }),
      model: originalBody.model,
      max_tokens: originalBody.max_tokens,
      temperature: originalBody.temperature,
      stream: true,
    };
    
    return {
      body,
      config: {
        headers: {
          'grazie-authenticate-jwt': token,
          'grazie-agent': '{"name":"aia:pycharm","version":"253.29346.331:253.29346.308"}',
          'User-Agent': 'ktor-client',
          'Content-Type': 'application/json',
          'Authorization': undefined
        }
      }
    };
  }
  
  async transformResponseOut(response, context) {
    const self = this;
    
    let isStreamEnded = false;

    const readable = new ReadableStream({
      start: async (controller) => {
        const reader = response.body.getReader();
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        
        let model = "unknown";
        let buffer = "";
        let currentIndex = 0;
        
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.startsWith("data:")) continue;

              const data = line.slice(5).trim();

              if (data === "[DONE]") {
                isStreamEnded = true;
                controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
                continue;
              }

              try {
                const chunk = JSON.parse(data);
                
                if (chunk.type === 'message_start') {
                  model = chunk.message?.model || model;
                }
                
                if (chunk.type === 'content_block_delta') {
                  const chatChunk = {
                    id: "chatcmpl-" + Date.now(),
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model: model,
                    choices: [
                      {
                        index: currentIndex++,
                        delta: {
                          content: chunk.delta?.text || "",
                        },
                        finish_reason: null,
                      },
                    ],
                  };
                  
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(chatChunk)}\n\n`));
                }
              }
              catch (parseError) {
                self.logger?.error(
                  `parseError: ${parseError.name} message: ${parseError.message} stack: ${parseError.stack} data: ${data}`
                );
              }
            }
          }
          
          if (buffer.trim()) {
            controller.enqueue(encoder.encode(buffer + "\n"));
          }

          if (!isStreamEnded) {
            controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
          }
        }
        catch (error) {
          try {
            controller.error(error);
          } catch (controllerError) {
            console.error(controllerError);
          }
        }
        finally {
          try {
            reader.releaseLock();
          } catch (releaseError) {
            console.error(releaseError);
          }
          controller.close();
        }
      }
    });

    return new Response(readable, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }
  
  _decodeJwt(token) {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const payload = Buffer.from(parts[1], 'base64url').toString('utf8');
      return JSON.parse(payload);
    } catch {
      return null;
    }
  }

  _verifyToken(token) {
    if (!token) return false;
    const data = this._decodeJwt(token);
    if (!data) return false;
    if ((data.exp || 0) <= Date.now() / 1000) return false;
    return true;
  }

  async _getToken(refreshToken, license) {
    if (this._verifyToken(this._token)) {
      return this._token;
    }

    const response = await fetch('https://api.jetbrains.ai/auth/jetbrains-jwt/provide-access/license/v2', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${refreshToken}`,
        'User-Agent': 'ktor-client',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ licenseId: license }),
    });

    if (!response.ok) {
      throw new Error(`Failed to get token: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    this._token = data.token;
    return this._token;
  }
  
}

module.exports = JetBrainsTransformer;
