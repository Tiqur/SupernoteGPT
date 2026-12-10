export interface CornerRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RelayConfig {
  relayUrl: string;
  room: string;
  token: string;
  prompt: string;
  screenWidth: number;
  screenHeight: number;
  cornerRegion: CornerRegion;
  modalAutoCloseMs: number;
  queuePages: boolean;
  includeEditedPages: boolean;
}

export const CONFIG_FILE_PATHS = [
  '/storage/emulated/0/MyStyle/supernote-gpt-config.json',
  '/storage/emulated/0/MyStyle/SupernoteGPT/config.json',
];

export const DEFAULT_CONFIG: RelayConfig = {
  relayUrl: '',
  room: 'manta-main',
  token: '',
  prompt: "Answer the user's handwritten question shown in the cropped image, using the full notebook page for context.",
  screenWidth: 1920,
  screenHeight: 2560,
  cornerRegion: {
    x: 0.954,
    y: 0.9655,
    width: 0.046,
    height: 0.0345,
  },
  modalAutoCloseMs: 2200,
  queuePages: false,
  includeEditedPages: false,
};

/**
 * Loads config from MyStyle after the caller obtains FILE:READ permission.
 */
export async function loadRelayConfig(): Promise<RelayConfig> {
  let problem = '';
  for (const path of CONFIG_FILE_PATHS) {
    let text: string;
    try {
      const res = await fetch(`file://${path}`);
      // Android's React Native file:// reads can succeed with status 0.
      if (!res.ok && res.status !== 0) continue;
      text = await res.text();
    } catch {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      problem ||= `Invalid JSON in ${path.split('/').pop()}.`;
      continue;
    }
    const relayUrl = typeof parsed?.relayUrl === 'string' ? parsed.relayUrl.trim() : '';
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    if (!relayUrl || !token || token === 'REPLACE_WITH_LONG_RANDOM_SECRET') {
      problem ||= `Fill in relayUrl and token in ${path.split('/').pop()}.`;
      continue;
    }
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      relayUrl,
      token,
      cornerRegion: { ...DEFAULT_CONFIG.cornerRegion, ...parsed.cornerRegion },
    };
  }
  throw new Error(problem || 'Could not read MyStyle/supernote-gpt-config.json. Check the filename and folder.');
}
