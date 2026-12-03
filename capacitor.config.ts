import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.harvester.app',
  appName: 'Harvester Wala',
  webDir: 'dist',
  backgroundColor: '#062612',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor'
  },
  ios: {
    contentInset: 'never',
    backgroundColor: '#062612'
  }
};

export default config;
