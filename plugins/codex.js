module.exports = class CodexTransformer {
  // From claude-code-router/packages/core/src/transformer/openai.responses.transformer.ts
  name = 'codex';

  async transformRequestIn(request, provider, context) {
    delete request.temperature;
    delete request.max_tokens;

    if (request.reasoning) {
      request.reasoning = {
        effort: request.reasoning.effort,
        summary: "detailed",
      };
    }

    const input = [];

    const systemMessages = request.messages.filter(
      (msg) => msg.role === "system"
    );
    if (systemMessages.length > 0) {
      const firstSystem = systemMessages[0];
      if (Array.isArray(firstSystem.content)) {
        firstSystem.content.forEach((item) => {
          let text = "";
          if (typeof item === "string") {
            text = item;
          } else if (item && typeof item === "object" && "text" in item) {
            text = item.text;
          }
          input.push({
            role: "system",
            content: text,
          });
        });
      } else {
        request.instructions = firstSystem.content;
      }
    }

    request.messages.forEach((message) => {
      if (message.role === "system") return;

      if (Array.isArray(message.content)) {
        const convertedContent = message.content
          .map((content) => this.normalizeRequestContent(content, message.role))
          .filter((content) => content !== null);

        if (convertedContent.length > 0) {
          message.content = convertedContent;
        } else {
          delete message.content;
        }
      }

      if (message.role === "tool") {
        const toolMessage = { ...message };
        toolMessage.type = "function_call_output";
        toolMessage.call_id = message.tool_call_id;
        toolMessage.output = message.content;
        delete toolMessage.cache_control;
        delete toolMessage.role;
        delete toolMessage.tool_call_id;
        delete toolMessage.content;
        input.push(toolMessage);
        return;
      }

      if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
        message.tool_calls.forEach((tool) => {
          input.push({
            type: "function_call",
            arguments: tool.function.arguments,
            name: tool.function.name,
            call_id: tool.id,
          });
        });
        return;
      }

      input.push(message);
    });

    request.input = input;
    delete request.messages;

    if (Array.isArray(request.tools)) {
      const webSearch = request.tools.find(
        (tool) => tool.function.name === "web_search"
      );

      request.tools = request.tools
        .filter((tool) => tool.function.name !== "web_search")
        .map((tool) => {
          if (tool.function.name === "WebSearch") {
            delete tool.function.parameters.properties.allowed_domains;
          }
          if (tool.function.name === "Edit") {
            return {
              type: tool.type,
              name: tool.function.name,
              description: tool.function.description,
              parameters: {
                ...tool.function.parameters,
                required: [
                  "file_path",
                  "old_string",
                  "new_string",
                  "replace_all",
                ],
              },
              strict: true,
            };
          }
          return {
            type: tool.type,
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
          };
        });

      if (webSearch) {
        request.tools.push({
          type: "web_search",
        });
      }
    }

    request.parallel_tool_calls = false;

    request['instructions'] = 'You are Codex, a coding agent based on GPT-5.';
    request['store'] = false;
    request['stream'] = true;

    return request;
  }

  async transformResponseOut(response) {
    if (!response.body) {
      return response;
    }

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    let isStreamEnded = false;

    const transformer = this;
    const stream = new ReadableStream({
      async start(controller) {
        const reader = response.body.getReader();

        let currentIndex = -1;
        let lastEventType = "";

        const getCurrentIndex = (eventType) => {
          if (eventType !== lastEventType) {
            currentIndex++;
            lastEventType = eventType;
          }
          return currentIndex;
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (!isStreamEnded) {
                const doneChunk = `data: [DONE]\n\n`;
                controller.enqueue(encoder.encode(doneChunk));
              }
              break;
            }

            const chunk = decoder.decode(value, { stream: true });
            buffer += chunk;

            let lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.trim()) continue;

              try {
                if (line.startsWith("event: ")) {
                  continue;
                } else if (line.startsWith("data: ")) {
                  const dataStr = line.slice(5).trim();
                  if (dataStr === "[DONE]") {
                    isStreamEnded = true;
                    controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
                    continue;
                  }

                  try {
                    const data = JSON.parse(dataStr);

                    if (data.type === "response.output_text.delta") {
                      const chatChunk = {
                        id: data.item_id || "chatcmpl-" + Date.now(),
                        object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000),
                        model: data.response?.model,
                        choices: [
                          {
                            index: getCurrentIndex(data.type),
                            delta: {
                              content: data.delta || "",
                            },
                            finish_reason: null,
                          },
                        ],
                      };

                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(chatChunk)}\n\n`
                        )
                      );
                    } else if (
                      data.type === "response.output_item.added" &&
                      data.item?.type === "function_call"
                    ) {
                      const functionCallChunk = {
                        id:
                          data.item.call_id ||
                          data.item.id ||
                          "chatcmpl-" + Date.now(),
                        object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000),
                        model: data.response?.model || "gpt-5-codex-",
                        choices: [
                          {
                            index: getCurrentIndex(data.type),
                            delta: {
                              role: "assistant",
                              tool_calls: [
                                {
                                  index: 0,
                                  id: data.item.call_id || data.item.id,
                                  function: {
                                    name: data.item.name || "",
                                    arguments: "",
                                  },
                                  type: "function",
                                },
                              ],
                            },
                            finish_reason: null,
                          },
                        ],
                      };

                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(functionCallChunk)}\n\n`
                        )
                      );
                    } else if (
                      data.type === "response.output_item.added" &&
                      data.item?.type === "message"
                    ) {
                      const contentItems = [];
                      (data.item.content || []).forEach((item) => {
                        if (item.type === "output_text") {
                          contentItems.push({
                            type: "text",
                            text: item.text || "",
                          });
                        }
                      });

                      const delta = { role: "assistant" };
                      if (
                        contentItems.length === 1 &&
                        contentItems[0].type === "text"
                      ) {
                        delta.content = contentItems[0].text;
                      } else if (contentItems.length > 0) {
                        delta.content = contentItems;
                      }
                      if (delta.content) {
                        const messageChunk = {
                          id: data.item.id || "chatcmpl-" + Date.now(),
                          object: "chat.completion.chunk",
                          created: Math.floor(Date.now() / 1000),
                          model: data.response?.model,
                          choices: [
                            {
                              index: getCurrentIndex(data.type),
                              delta,
                              finish_reason: null,
                            },
                          ],
                        };

                        controller.enqueue(
                          encoder.encode(
                            `data: ${JSON.stringify(messageChunk)}\n\n`
                          )
                        );
                      }
                    } else if (
                      data.type === "response.output_text.annotation.added"
                    ) {
                      const annotationChunk = {
                        id: data.item_id || "chatcmpl-" + Date.now(),
                        object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000),
                        model: data.response?.model || "gpt-5-codex",
                        choices: [
                          {
                            index: getCurrentIndex(data.type),
                            delta: {
                              annotations: [
                                {
                                  type: "url_citation",
                                  url_citation: {
                                    url: data.annotation?.url || "",
                                    title: data.annotation?.title || "",
                                    content: "",
                                    start_index:
                                      data.annotation?.start_index || 0,
                                    end_index:
                                      data.annotation?.end_index || 0,
                                  },
                                },
                              ],
                            },
                            finish_reason: null,
                          },
                        ],
                      };

                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(annotationChunk)}\n\n`
                        )
                      );
                    } else if (
                      data.type === "response.function_call_arguments.delta"
                    ) {
                      const functionCallChunk = {
                        id: data.item_id || "chatcmpl-" + Date.now(),
                        object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000),
                        model: data.response?.model || "gpt-5-codex-",
                        choices: [
                          {
                            index: getCurrentIndex(data.type),
                            delta: {
                              tool_calls: [
                                {
                                  index: 0,
                                  function: {
                                    arguments: data.delta || "",
                                  },
                                },
                              ],
                            },
                            finish_reason: null,
                          },
                        ],
                      };

                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(functionCallChunk)}\n\n`
                        )
                      );
                    } else if (data.type === "response.completed") {
                      const finishReason = data.response?.output?.some(
                        (item) => item.type === "function_call"
                      )
                        ? "tool_calls"
                        : "stop";

                      const endChunk = {
                        id: data.response?.id || "chatcmpl-" + Date.now(),
                        object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000),
                        model: data.response?.model || "gpt-5-codex-",
                        choices: [
                          {
                            index: 0,
                            delta: {},
                            finish_reason: finishReason,
                          },
                        ],
                      };

                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(endChunk)}\n\n`
                        )
                      );
                      isStreamEnded = true;
                    } else if (
                      data.type === "response.reasoning_summary_text.delta"
                    ) {
                      const thinkingChunk = {
                        id: data.item_id || "chatcmpl-" + Date.now(),
                        object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000),
                        model: data.response?.model,
                        choices: [
                          {
                            index: getCurrentIndex(data.type),
                            delta: {
                              thinking: {
                                content: data.delta || "",
                              },
                            },
                            finish_reason: null,
                          },
                        ],
                      };

                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(thinkingChunk)}\n\n`
                        )
                      );
                    } else if (
                      data.type === "response.reasoning_summary_part.done" &&
                      data.part
                    ) {
                      const thinkingChunk = {
                        id: data.item_id || "chatcmpl-" + Date.now(),
                        object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000),
                        model: data.response?.model,
                        choices: [
                          {
                            index: currentIndex,
                            delta: {
                              thinking: {
                                signature: data.item_id,
                              },
                            },
                            finish_reason: null,
                          },
                        ],
                      };

                      controller.enqueue(
                        encoder.encode(
                          `data: ${JSON.stringify(thinkingChunk)}\n\n`
                        )
                      );
                    }
                  } catch (e) {
                    controller.enqueue(encoder.encode(line + "\n"));
                  }
                } else {
                  controller.enqueue(encoder.encode(line + "\n"));
                }
              } catch (error) {
                console.error("Error processing line:", line, error);
                controller.enqueue(encoder.encode(line + "\n"));
              }
            }
          }

          if (buffer.trim()) {
            controller.enqueue(encoder.encode(buffer + "\n"));
          }

          if (!isStreamEnded) {
            const doneChunk = `data: [DONE]\n\n`;
            controller.enqueue(encoder.encode(doneChunk));
          }
        } catch (error) {
          console.error("Stream error:", error);
          controller.error(error);
        } finally {
          try {
            reader.releaseLock();
          } catch (e) {
            console.error("Error releasing reader lock:", e);
          }
          controller.close();
        }
      },
    });

    return new Response(
      stream,
      {
        status: response.status,
        statusText: response.statusText,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*",
        },
      }
    );

    return response;
  }

  normalizeRequestContent(content, role) {
    const clone = { ...content };
    delete clone.cache_control;

    if (content.type === "text") {
      return {
        type: role === "assistant" ? "output_text" : "input_text",
        text: content.text,
      };
    }

    if (content.type === "image_url") {
      const imagePayload = {
        type: role === "assistant" ? "output_image" : "input_image",
      };

      if (typeof content.image_url?.url === "string") {
        imagePayload.image_url = content.image_url.url;
      }

      return imagePayload;
    }

    return null;
  }

};
