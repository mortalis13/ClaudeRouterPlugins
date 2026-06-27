class CopilotTransformer {
  name = "copilot";
  
  constructor() {
    this._token = null;
    this._tokenExpiresAt = null;
  }

  async auth(request, provider) {
    const token = await this._getToken(provider.apiKey);
    
    const headers = {
      'authorization': `Bearer ${token}`,
      'Editor-Version': 'vscode/1.100.3'
    };
    return {
      body: request,
      config: { headers }
    };
  }
  
  async _getToken(refreshToken) {
    if (this._token && this._tokenExpiresAt && Date.now() < this._tokenExpiresAt - 60000) {
      return this._token;
    }

    const response = await fetch('https://api.github.com/copilot_internal/v2/token', {
      headers: {
        'authorization': `token ${refreshToken}`,
        'editor-version': 'vscode/1.100.3',
      }
    });

    if (!response.ok) {
      throw new Error(`Failed to get Copilot token: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    this._token = data.token;
    this._tokenExpiresAt = data.expires_at * 1000;

    return this._token;
  }
  
}

module.exports = CopilotTransformer;
