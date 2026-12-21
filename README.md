
# BrowseGPT

https://browsegpt.ai

Chrome extension to automate your browser with artificial intelligence.

## Local development setup instructions

Start by installing Vue in the /extension folder
```bash
cd extension
npm install
```

Go to chrome://extensions in your browser, then click "Load unpacked". Select the /extension folder.

The next step is to add an API key to your environment. By default the server uses Claude Haiku 4.5:
```bash
export ANTHROPIC_API_KEY=<your key>
```

To use OpenAI (gpt-5.4-mini) instead:
```bash
export MODEL_PROVIDER=openai
export OPENAI_API_KEY=<your key>
```

Set `MODEL` to override the provider's default model.

To run the Node.js server that sends requests to the model:

```bash
cd server
node app.js
```

At this point you should be able to launch the Chrome extension in your browser and start testing.
