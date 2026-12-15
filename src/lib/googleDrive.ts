import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { safeResponseJson } from './api';

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
provider.addScope('https://www.googleapis.com/auth/drive.file');

let isSigningIn = false;
let cachedAccessToken: string | null = null;

export function initDriveAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void,
) {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        onAuthSuccess?.(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        onAuthFailure?.();
      }
    } else {
      cachedAccessToken = null;
      onAuthFailure?.();
    }
  });
}

export async function signInForGoogleDrive(): Promise<{ user: User; accessToken: string }> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Google Drive アクセストークンの取得に失敗しました');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getCachedDriveToken(): string | null {
  return cachedAccessToken;
}

export function getCurrentDriveUser(): User | null {
  return auth.currentUser;
}

export async function signOutGoogleDrive(): Promise<void> {
  await auth.signOut();
  cachedAccessToken = null;
}

export interface DriveUploadResult {
  ok: boolean;
  fileId: string;
  name: string;
  webViewLink: string;
  webContentLink?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export async function uploadVideoToGoogleDrive(params: {
  videoId: string;
  mode?: 'progressive' | 'audio';
  title?: string;
  accessToken?: string;
}): Promise<DriveUploadResult> {
  let token = params.accessToken || cachedAccessToken;
  if (!token) {
    const signed = await signInForGoogleDrive();
    token = signed.accessToken;
  }

  const res = await fetch('/api/v1/drive/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      videoId: params.videoId,
      mode: params.mode || 'progressive',
      title: params.title,
    }),
  });

  const data = await safeResponseJson<Partial<DriveUploadResult> & { error?: string }>(res);
  if (!res.ok || !data.ok) {
    if (res.status === 401) {
      cachedAccessToken = null;
    }
    throw new Error(data.error || `Google Drive への保存に失敗しました (${res.status})`);
  }
  return data as DriveUploadResult;
}
