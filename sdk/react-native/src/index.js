import { NativeModules } from 'react-native';
import { createClient } from './client';

const client = createClient(() => {
  const native = NativeModules.CodePusherNative;
  if (!native) {
    throw new Error('react-native-codepusher: the native module is missing. Rebuild the app after installing the package.');
  }
  return native;
});

export const { checkForUpdate, download, notifyAppReady, getCurrentPackage, restart, sync } = client;
export default client;
