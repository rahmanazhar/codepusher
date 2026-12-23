// Kept apart from index.js so it can be tested without React Native.
export function createClient(getNative) {
  const checkForUpdate = () => getNative().checkForUpdate();
  const download = (update) => getNative().download(update);
  const notifyAppReady = () => getNative().notifyAppReady();
  const getCurrentPackage = () => getNative().getCurrentPackage();
  const restart = () => getNative().restart();

  // Confirms the running bundle, then fetches any update. Mandatory updates
  // restart the app right away by default. Others wait for the next launch.
  async function sync({ installMode = 'nextLaunch', mandatoryInstallMode = 'immediate' } = {}) {
    await notifyAppReady();
    const update = await checkForUpdate();
    if (!update) return 'upToDate';
    await download(update);
    if ((update.mandatory ? mandatoryInstallMode : installMode) === 'immediate') restart();
    return 'installed';
  }

  return { checkForUpdate, download, notifyAppReady, getCurrentPackage, restart, sync };
}
