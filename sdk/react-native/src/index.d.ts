export interface Update {
  label: string;
  packageHash: string;
  size: number;
  description: string;
  mandatory: boolean;
  downloadUrl: string;
}

export interface Package {
  label: string;
  packageHash: string;
}

export type InstallMode = 'immediate' | 'nextLaunch';

export interface SyncOptions {
  /** When to switch to a normal update. Defaults to 'nextLaunch'. */
  installMode?: InstallMode;
  /** When to switch to a mandatory update. Defaults to 'immediate'. */
  mandatoryInstallMode?: InstallMode;
}

export function checkForUpdate(): Promise<Update | null>;
export function download(update: Update): Promise<void>;
export function notifyAppReady(): Promise<void>;
export function getCurrentPackage(): Promise<Package | null>;
/** Applies a downloaded update and starts the JavaScript again. */
export function restart(): void;
export function sync(options?: SyncOptions): Promise<'upToDate' | 'installed'>;

declare const CodePusher: {
  checkForUpdate: typeof checkForUpdate;
  download: typeof download;
  notifyAppReady: typeof notifyAppReady;
  getCurrentPackage: typeof getCurrentPackage;
  restart: typeof restart;
  sync: typeof sync;
};
export default CodePusher;
