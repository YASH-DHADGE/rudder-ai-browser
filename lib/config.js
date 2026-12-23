export const APP_NAME = 'Rudder';

// `prefer` picks the first model to select once the provider's live model list is loaded.
export const PROVIDERS = {
  gemini: {
    label: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyUrl: 'https://aistudio.google.com/apikey',
    fallbackModels: ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'],
    prefer: [/^gemini-helium$/, /^gemini-.*flash(?!.*lite)/, /^gemini-/],
  },
  mistral: {
    label: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    keyUrl: 'https://console.mistral.ai/api-keys',
    fallbackModels: ['mistral-medium-latest', 'mistral-large-latest', 'mistral-small-latest'],
    prefer: [/^mistral-medium-latest$/, /^mistral-large-latest$/, /^mistral-/],
  },
  xai: {
    label: 'Grok',
    baseUrl: 'https://api.x.ai/v1',
    keyUrl: 'https://console.x.ai',
    // 4.6 before 4.7: xAI's docs list 4.7 as text-only, and screenshots need image input.
    fallbackModels: ['grok-4.6', 'grok-4.7'],
    prefer: [/^grok-4\.6$/, /^grok-/],
  },
  custom: {
    label: 'Custom',
    baseUrl: '',
    keyUrl: '',
    fallbackModels: [],
    prefer: [/./],
  },
};

const NOT_CHAT =
  /embed|tts|whisper|transcri|voxtral|audio|live|translate|imagen|image|imagine|video|veo|lyria|moderation|ocr|aqa|robotics|speech|voice/i;

export const isChatModel = (id) => !NOT_CHAT.test(id);

export function pickDefaultModel(providerId, models) {
  for (const re of PROVIDERS[providerId].prefer) {
    const hit = models.find((m) => re.test(m));
    if (hit) return hit;
  }
  return models[0] || '';
}

// "bank" matches any hostname containing the word. Entries with a dot match that domain
// and its subdomains.
export const DEFAULT_BLOCKED = [
  'bank', 'paypal.com', 'wise.com', 'stripe.com', 'venmo.com', 'razorpay.com', 'phonepe.com', 'paytm.com',
  'chase.com', 'wellsfargo.com', 'capitalone.com', 'americanexpress.com', 'onlinesbi.sbi', 'zerodha.com',
  'coinbase.com', 'binance.com', 'kraken.com',
  '1password.com', 'lastpass.com', 'bitwarden.com', 'dashlane.com', 'passwords.google.com',
];

export const DEFAULT_SETTINGS = {
  keys: { gemini: '', mistral: '', xai: '', custom: '' },
  customBaseUrl: '',
  models: {}, // providerId -> list fetched from the API
  selected: { provider: '', model: '' },
  mode: 'ask', // 'ask' | 'auto'
  allowedHosts: [],
  blockedHosts: DEFAULT_BLOCKED,
  maxSteps: 40,
};

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    ...settings,
    keys: { ...DEFAULT_SETTINGS.keys, ...settings?.keys },
  };
}

export const saveSettings = (settings) => chrome.storage.local.set({ settings });

export const baseUrlFor = (providerId, settings) =>
  (providerId === 'custom' ? settings.customBaseUrl : PROVIDERS[providerId].baseUrl).trim().replace(/\/+$/, '');

export const isConfigured = (providerId, settings) =>
  providerId === 'custom' ? Boolean(settings.customBaseUrl) : Boolean(settings.keys[providerId]);
