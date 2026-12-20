# How to get a Gemini API key

Gemini Vision uses a separate key from Google Cloud. It comes from Google AI Studio, not the Cloud Console.

1. Go to [Google AI Studio](https://aistudio.google.com/app/apikey)
2. Sign in with your Google account
3. Click "Create API key" and pick a project (or let it create one for you)
   - If you want to use a project from Google Cloud and it is not in the list, add it first with Dashboard > Projects > "Import projects"
4. Copy the key
5. In the plugin, open the Engines page of the settings, select **Gemini Vision** for recognition, then "Gemini key", paste it, and Save

## If the key does not work
- Wait a minute and try again, a new key does not always start working right away
- Open [Projects in AI Studio](https://aistudio.google.com/projects). If your project says "Verification needed", click "Verify project" and confirm it with your phone. Google asks for this on the free tier if the project is not your first one or was made outside of AI Studio
- If your project says "Prepay required" or "No credits", it has a billing account but no credits, and Gemini refuses every request. The plugin can still say that Google accepts the key. Add credits in [AI Studio billing](https://aistudio.google.com/billing) (usually $5 or more), or create a key in a project without a billing account to stay on the free tier
