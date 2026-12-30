import { useSyncExternalStore } from 'react';
import { getState, subscribe, type AppState } from './app-store';

export function useAppState(): AppState {
  return useSyncExternalStore(subscribe, getState, getState);
}
