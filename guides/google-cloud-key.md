# How to get a Google Cloud API key

## Step 1: Create a Google Cloud Project
1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Click "Select a project" at the top, then "New Project"
3. Give your project a name (any name would work) and click "Create"

## Step 2: Turn On Billing
Google asks for a billing account even if you never leave the free tier. Translation does not work without it
1. Go to [Billing > My projects](https://console.cloud.google.com/billing/projects)
2. If you don't have a billing account yet, create one. You will have to add a payment method
3. If your project shows no billing account, open the menu in its row, click "Change billing", choose your account and click "Set account"

## Step 3: Enable Required APIs
1. Go to [APIs & Services > Library](https://console.cloud.google.com/apis/library)
2. Make sure your new project is selected at the top
3. Search for and enable:
   - **Cloud Vision API**
   - **Cloud Translation API**

## Step 4: Create an API Key
1. Go to [APIs & Services > Credentials](https://console.cloud.google.com/apis/credentials)
2. Click "Create Credentials" > "API Key"
   - *API restrictions*: select "Cloud Vision API" and "Cloud Translation API". Google does not create a key without a restriction. If one of them is not in the list, go back to Step 3 and enable it
   - *Application restrictions*: None
   - *Authenticate API calls through a service account*: keep unchecked
3. Click "Create" and copy your new API key

![API-Key-Restriction](../assets/google-cloud-key-4.jpg)

If you need to find this API key later - click its name on the Credentials page and press "Show key" button

![API-Key-page](../assets/google-cloud-key-1.jpg)
![API-Key-modal](../assets/google-cloud-key-2.jpg)

## Step 5: Add API Key to Plugin
1. Open the Decky Translator plugin on your Steam Deck
2. Press <picture><source media="(prefers-color-scheme: dark)" srcset="../assets/icons/light/gear.svg"><img height="16" alt="Settings" src="../assets/icons/dark/gear.svg"></picture> to open the settings
3. On the Engines page select Google Cloud for recognition and/or translation
4. Select "Google Cloud key"
5. Enter your Google Cloud API key
6. Click "Save"

## API Key usually looks like this (but you should have your own):
![API-Key-SteamOS](../assets/google-cloud-key-3.jpg)

## IMPORTANT: NEVER SHARE THIS API KEY WITH ANYONE!

## Pricing Note
Google Cloud offers a free tier that should be sufficient for personal use:
- **Vision API**: First 1,000 units/month free
- **Translation API**: First 500,000 characters/month free

**From my own experience**, even everyday usage of Decky Translator with Google Cloud for both recognition and translation rarely goes beyond their free tier. 
Only once I had to pay around 1€/month - and that was during VERY active development and testing phase. 

**But if you want to stay on the safe side anyway** - you could set up a budget in [Billing > Budgets & Alerts](https://console.cloud.google.com/billing/budgets). Google will email you when you get close to it, but it will not stop the spending for you

![API-Key-Budget](../assets/google-cloud-key-5.jpg)
