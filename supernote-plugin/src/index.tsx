import React, { useEffect, useState } from 'react';
import { Pressable, Switch, Text, ToastAndroid, View } from 'react-native';
import { PluginCommAPI, PluginManager } from 'sn-plugin-lib';
import { loadRelayConfig } from './config';
import { captureAndSendToRelay } from './capture';

const SEND_BUTTON_ID = 101;
let sending = false;
let includeEditedOverride: boolean | undefined;
let settingsValue: boolean | null = null;
let setSettingsView: ((value: boolean | null) => void) | undefined;

function updateSettings(value: boolean | null): void {
  settingsValue = value;
  setSettingsView?.(value);
}

function notify(text: string): void {
  try { ToastAndroid.show(`GPT Relay: ${text}`, ToastAndroid.LONG); } catch { /* Best effort. */ }
}

async function sendSelection(): Promise<void> {
  if (sending) return;
  sending = true;
  try {
    const selection = await PluginCommAPI.getLassoRect();
    if (!selection.success || !selection.result) throw new Error('Select handwritten strokes with the lasso first.');
    for (const permission of ['plugin.permission.FILE:READ', 'plugin.permission.FILE:WRITE', 'plugin.permission.INTERNET']) {
      if (await PluginManager.hasPermission(permission) === 1) continue;
      const result = await PluginManager.requestPermission(permission);
      if (result !== 1 && result !== 2) throw new Error(`Permission not granted: ${permission.split('.').pop()}`);
    }
    const config = await loadRelayConfig();
    const result = await captureAndSendToRelay({ ...config, includeEditedPages: includeEditedOverride ?? config.includeEditedPages }, selection.result, () => {});
    notify(result.message);
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Could not send selection');
  } finally {
    sending = false;
  }
}

export function initSupernoteGptPlugin(): void {
  PluginManager.init();
  void PluginManager.registerConfigButton().catch(console.error);
  PluginManager.registerConfigButtonListener({
    async onClick() {
      try {
        const configured = includeEditedOverride ?? (await loadRelayConfig()).includeEditedPages;
        updateSettings(configured);
        if (!await PluginManager.showPluginView()) notify('Could not open settings');
      } catch {
        notify('Could not read settings. Grant file access with a lasso send first.');
      }
    },
  });
  void PluginManager.registerButton(2, ['NOTE'], {
    id: SEND_BUTTON_ID,
    name: 'Send to GPT',
    editDataTypes: [0],
    showType: 0,
  }).catch(console.error);
  PluginManager.registerButtonListener({
    onButtonPress(event) {
      if (event.id === SEND_BUTTON_ID) void sendSelection();
    },
  });
}

export default function App() {
  const [value, setValue] = useState(settingsValue);
  useEffect(() => {
    setSettingsView = setValue;
    setValue(settingsValue);
    return () => { setSettingsView = undefined; };
  }, []);
  if (value === null) return null;
  return (
    <View style={{ flex: 1, backgroundColor: '#fff', padding: 32 }}>
      <Text style={{ color: '#000', fontSize: 24 }}>GPT Relay settings</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginVertical: 20 }}>
        <Text style={{ color: '#000', fontSize: 18 }}>Include edited pages</Text>
        <Switch accessibilityLabel="Include edited pages" value={value} onValueChange={(enabled) => {
          includeEditedOverride = enabled;
          updateSettings(enabled);
        }} />
      </View>
      <Text style={{ color: '#000' }}>Session only. The first send records a baseline. Later sends include edits in that notebook.</Text>
      <Pressable accessibilityRole="button" style={{ paddingVertical: 20 }} onPress={() => {
        updateSettings(null);
        void PluginManager.closePluginView().catch(console.error);
      }}><Text style={{ color: '#000', fontSize: 18 }}>Done</Text></Pressable>
    </View>
  );
}
