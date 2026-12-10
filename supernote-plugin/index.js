import { AppRegistry } from 'react-native';
import App, { initSupernoteGptPlugin } from './src/index';
import config from './PluginConfig.json';

AppRegistry.registerComponent(config.pluginKey, () => App);
initSupernoteGptPlugin();
