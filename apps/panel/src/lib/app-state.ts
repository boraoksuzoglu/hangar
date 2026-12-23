// Who is signed in and how Hangar is set up (GET /state), for every page.

import { createContext, useContext } from 'react';
import { type AppState } from './api.ts';

type Ctx = { state: AppState; refresh: () => Promise<void> };

export const StateCtx = createContext<Ctx | null>(null);

export const useAppState = () => useContext(StateCtx)!;
