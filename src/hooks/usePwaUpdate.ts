import { useCallback, useEffect, useRef, useState } from 'react';
import { useRegisterSW } from 'virtual:pwa-register/react';
import { APP_VERSION } from '../constants/appVersion';

export type UpdateCheckStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'update-available'
  | 'offline'
  | 'error';

export interface PwaUpdateController {
  needRefresh: boolean;
  showPrompt: boolean;
  isUpdating: boolean;
  availableVersion: string | null;
  checkStatus: UpdateCheckStatus;
  statusMessage: string | null;
  checkForUpdate: () => Promise<void>;
  applyUpdate: () => Promise<void>;
  dismissPrompt: () => void;
}

const INSTALL_WAIT_TIMEOUT_MS = 15_000;
const RELOAD_FALLBACK_TIMEOUT_MS = 4_000;
const VERSION_FETCH_TIMEOUT_MS = 10_000;
const SW_ONLY_UPDATE_TOKEN = '__sw__';

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, '');
}

const CURRENT_APP_VERSION = normalizeVersion(APP_VERSION);

function waitForInstallingWorker(
  worker: ServiceWorker,
  timeoutMs = INSTALL_WAIT_TIMEOUT_MS,
): Promise<'installed' | 'redundant' | 'timeout'> {
  if (worker.state === 'installed') return Promise.resolve('installed');
  if (worker.state === 'redundant') return Promise.resolve('redundant');

  return new Promise((resolve) => {
    let settled = false;

    const finish = (result: 'installed' | 'redundant' | 'timeout') => {
      if (settled) return;
      settled = true;
      worker.removeEventListener('statechange', handleStateChange);
      window.clearTimeout(timerId);
      resolve(result);
    };

    const handleStateChange = () => {
      if (worker.state === 'installed') {
        finish('installed');
      } else if (worker.state === 'redundant') {
        finish('redundant');
      }
    };

    const timerId = window.setTimeout(() => finish('timeout'), timeoutMs);
    worker.addEventListener('statechange', handleStateChange);
  });
}

async function fetchRemoteVersion(
  timeoutMs = VERSION_FETCH_TIMEOUT_MS,
): Promise<string> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(
      `${import.meta.env.BASE_URL}version.json?t=${Date.now()}`,
      {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache',
        },
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = (await response.json()) as { version?: unknown };
    if (typeof data?.version !== 'string') {
      throw new Error('Invalid version payload');
    }
    const normalized = normalizeVersion(data.version);
    if (normalized.length === 0) {
      throw new Error('Invalid version payload');
    }
    return normalized;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

export function usePwaUpdate(): PwaUpdateController {
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [checkStatus, setCheckStatus] = useState<UpdateCheckStatus>('idle');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [remoteUpdateVersion, setRemoteUpdateVersion] = useState<string | null>(
    null,
  );

  const registrationRef = useRef<ServiceWorkerRegistration | undefined>(
    undefined,
  );
  const isMountedRef = useRef(true);
  const swNeedRefreshRef = useRef(false);
  const remoteUpdateVersionRef = useRef<string | null>(null);
  const autoCheckPromiseRef = useRef<Promise<void> | null>(null);
  const isManualCheckingRef = useRef(false);
  const hasInitialVersionCheckSettledRef = useRef(false);
  const isSwCheckingRef = useRef(false);
  const isUpdatingRef = useRef(false);
  const reloadFallbackTimerRef = useRef<number | null>(null);
  const skipWaitingReloadTimerRef = useRef<number | null>(null);

  const {
    needRefresh: [swNeedRefresh, setSwNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    immediate: true,
    onRegisteredSW(_swScriptUrl, registration) {
      if (import.meta.env.DEV) return;
      registrationRef.current = registration;
      if (registration?.waiting) {
        swNeedRefreshRef.current = true;
        setSwNeedRefresh(true);
        if (!isManualCheckingRef.current) {
          setCheckStatus('update-available');
          setStatusMessage(
            remoteUpdateVersionRef.current
              ? `Update tersedia (v${remoteUpdateVersionRef.current})!`
              : 'Update tersedia!',
          );
        }
      }
    },
    onNeedRefresh() {
      if (import.meta.env.DEV) return;
      swNeedRefreshRef.current = true;
      if (!isManualCheckingRef.current) {
        setCheckStatus('update-available');
        setStatusMessage(
          remoteUpdateVersionRef.current
            ? `Update tersedia (v${remoteUpdateVersionRef.current})!`
            : 'Update tersedia!',
        );
      }
    },
    onRegisterError(_error) {
      // Abaikan error registrasi SW di mode pengembangan atau browser yang membatasi SW
    },
  });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    swNeedRefreshRef.current = swNeedRefresh;
  }, [swNeedRefresh]);

  useEffect(() => {
    remoteUpdateVersionRef.current = remoteUpdateVersion;
  }, [remoteUpdateVersion]);

  useEffect(() => {
    return () => {
      if (reloadFallbackTimerRef.current !== null) {
        window.clearTimeout(reloadFallbackTimerRef.current);
      }
      if (skipWaitingReloadTimerRef.current !== null) {
        window.clearTimeout(skipWaitingReloadTimerRef.current);
      }
    };
  }, []);

  const resolveRegistration = useCallback(async (forceRefresh = false) => {
    if (import.meta.env.DEV) {
      return undefined;
    }
    if (!forceRefresh && registrationRef.current) {
      return registrationRef.current;
    }
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return undefined;
    }
    try {
      const reg =
        (await navigator.serviceWorker.getRegistration(
          import.meta.env.BASE_URL,
        )) ?? (await navigator.serviceWorker.getRegistration());
      if (reg) {
        registrationRef.current = reg;
      }
      return reg ?? registrationRef.current;
    } catch {
      return registrationRef.current;
    }
  }, []);

  const clearAppCachesAndUnregisterSw = useCallback(async () => {
    try {
      if (typeof window !== 'undefined' && 'caches' in window) {
        const normalizedBase = import.meta.env.BASE_URL.replace(/\/+$/, '');
        const appScopePrefix = new URL(
          import.meta.env.BASE_URL,
          window.location.origin,
        ).href;
        const cacheKeys = await window.caches.keys();
        const targetKeys = cacheKeys.filter((key) => {
          if (
            key.includes('workbox-precache') &&
            key.includes(appScopePrefix)
          ) {
            return true;
          }
          if (
            normalizedBase.length > 0 &&
            key.includes(normalizedBase) &&
            !key.includes('google-fonts')
          ) {
            return true;
          }
          return false;
        });
        await Promise.all(targetKeys.map((key) => window.caches.delete(key)));
      }
    } catch {
      // Abaikan error pembersihan cache agar proses reload tetap berjalan
    }

    try {
      const reg = await resolveRegistration(true);
      if (reg) {
        await reg.unregister();
      }
      registrationRef.current = undefined;
    } catch {
      // Abaikan error unregister SW agar proses reload tetap berjalan
    }
  }, [resolveRegistration]);

  const triggerBackgroundSwUpdate = useCallback(() => {
    if (
      import.meta.env.DEV ||
      isSwCheckingRef.current ||
      isUpdatingRef.current
    ) {
      return;
    }

    isSwCheckingRef.current = true;
    void (async () => {
      try {
        const reg = await resolveRegistration(true);
        if (!reg) return;
        await reg.update();
        if (reg.waiting && isMountedRef.current) {
          swNeedRefreshRef.current = true;
          setSwNeedRefresh(true);
          if (!isManualCheckingRef.current) {
            setCheckStatus('update-available');
            setStatusMessage(
              remoteUpdateVersionRef.current
                ? `Update tersedia (v${remoteUpdateVersionRef.current})!`
                : 'Update tersedia!',
            );
          }
        }
      } catch {
        // Pengecekan SW di latar belakang tidak boleh mengganggu pengalaman pengguna
      } finally {
        isSwCheckingRef.current = false;
      }
    })();
  }, [resolveRegistration, setSwNeedRefresh]);

  const runAutoCheck = useCallback((): Promise<void> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return Promise.resolve();
    }
    if (autoCheckPromiseRef.current) {
      return autoCheckPromiseRef.current;
    }
    if (isManualCheckingRef.current || isUpdatingRef.current) {
      return Promise.resolve();
    }

    const run = (async () => {
      try {
        const versionPromise = fetchRemoteVersion();
        triggerBackgroundSwUpdate();

        const remoteVersion = await versionPromise;
        if (!isMountedRef.current) return;

        const isFirstSettledVersionCheck =
          !hasInitialVersionCheckSettledRef.current;
        hasInitialVersionCheckSettledRef.current = true;

        if (remoteVersion !== CURRENT_APP_VERSION) {
          remoteUpdateVersionRef.current = remoteVersion;
          setRemoteUpdateVersion(remoteVersion);
          if (isFirstSettledVersionCheck) {
            setDismissedVersion((prev) =>
              prev === SW_ONLY_UPDATE_TOKEN ? remoteVersion : prev,
            );
          }
          if (!isManualCheckingRef.current) {
            setCheckStatus('update-available');
            setStatusMessage(`Update tersedia (v${remoteVersion})!`);
          }
        } else if (remoteUpdateVersionRef.current !== null) {
          remoteUpdateVersionRef.current = null;
          setRemoteUpdateVersion(null);
          if (!swNeedRefreshRef.current && !isManualCheckingRef.current) {
            setCheckStatus((prev) =>
              prev === 'update-available' ? 'idle' : prev,
            );
            setStatusMessage((prev) =>
              prev && prev.startsWith('Update tersedia') ? null : prev,
            );
          }
        }
      } catch {
        // Abaikan error pengecekan versi di latar belakang
      }
    })().finally(() => {
      if (autoCheckPromiseRef.current === run) {
        autoCheckPromiseRef.current = null;
      }
    });

    autoCheckPromiseRef.current = run;
    return run;
  }, [triggerBackgroundSwUpdate]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || navigator.onLine) {
      void runAutoCheck();
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void runAutoCheck();
      }
    };

    const handleOnline = () => {
      void runAutoCheck();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
    };
  }, [runAutoCheck]);

  const checkForUpdate = useCallback(async () => {
    if (isManualCheckingRef.current || isUpdatingRef.current) return;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setCheckStatus('offline');
      setStatusMessage('Sedang offline — hubungkan internet untuk cek update');
      return;
    }

    isManualCheckingRef.current = true;
    setCheckStatus('checking');
    setStatusMessage('Mengecek...');

    try {
      if (autoCheckPromiseRef.current) {
        await autoCheckPromiseRef.current.catch(() => undefined);
      }
      if (!isMountedRef.current) return;

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setCheckStatus('offline');
        setStatusMessage(
          'Sedang offline — hubungkan internet untuk cek update',
        );
        return;
      }

      const registration = await resolveRegistration(true);
      if (!isMountedRef.current) return;

      let remoteVersion: string | null = null;
      let versionFetchFailed = false;
      try {
        remoteVersion = await fetchRemoteVersion();
      } catch {
        versionFetchFailed = true;
      }
      if (!isMountedRef.current) return;

      let hasWaitingSw = Boolean(
        registration?.waiting || swNeedRefreshRef.current,
      );
      if (registration) {
        try {
          await registration.update();
          if (!isMountedRef.current) return;
          if (registration.waiting || swNeedRefreshRef.current) {
            hasWaitingSw = true;
          } else if (registration.installing) {
            const outcome = await waitForInstallingWorker(
              registration.installing,
            );
            if (!isMountedRef.current) return;
            if (
              (outcome === 'installed' &&
                (navigator.serviceWorker.controller || registration.waiting)) ||
              registration.waiting ||
              swNeedRefreshRef.current
            ) {
              hasWaitingSw = true;
            }
          }
        } catch {
          // Abaikan error SW ringan agar tidak dianggap offline bila version.json berhasil diakses
        }
      }
      if (!isMountedRef.current) return;
      if (registration?.waiting || swNeedRefreshRef.current) {
        hasWaitingSw = true;
      }

      const hasRemoteNewVersion =
        remoteVersion !== null && remoteVersion !== CURRENT_APP_VERSION;

      if (remoteVersion !== null) {
        const isFirstSettledVersionCheck =
          !hasInitialVersionCheckSettledRef.current;
        hasInitialVersionCheckSettledRef.current = true;
        if (hasRemoteNewVersion && isFirstSettledVersionCheck) {
          setDismissedVersion((prev) =>
            prev === SW_ONLY_UPDATE_TOKEN ? remoteVersion : prev,
          );
        }
      }

      if (hasRemoteNewVersion || hasWaitingSw) {
        if (hasWaitingSw) {
          swNeedRefreshRef.current = true;
          setSwNeedRefresh(true);
        }
        if (hasRemoteNewVersion && remoteVersion) {
          remoteUpdateVersionRef.current = remoteVersion;
          setRemoteUpdateVersion(remoteVersion);
        }
        const displayVersion = hasRemoteNewVersion
          ? remoteVersion
          : remoteUpdateVersionRef.current;
        setCheckStatus('update-available');
        setStatusMessage(
          displayVersion
            ? `Update tersedia (v${displayVersion})!`
            : 'Update tersedia!',
        );
        return;
      }

      if (versionFetchFailed) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          setCheckStatus('offline');
          setStatusMessage(
            'Sedang offline — hubungkan internet untuk cek update',
          );
        } else {
          setCheckStatus('error');
          setStatusMessage(
            'Gagal mengecek update. Periksa koneksi internet lalu coba lagi.',
          );
        }
        return;
      }

      remoteUpdateVersionRef.current = null;
      setRemoteUpdateVersion(null);
      setCheckStatus('up-to-date');
      setStatusMessage('Aplikasi sudah versi terbaru');
    } finally {
      isManualCheckingRef.current = false;
    }
  }, [resolveRegistration, setSwNeedRefresh]);

  const applyUpdate = useCallback(async () => {
    if (isUpdatingRef.current) return;
    isUpdatingRef.current = true;
    setIsUpdating(true);

    const abortOffline = () => {
      if (reloadFallbackTimerRef.current !== null) {
        window.clearTimeout(reloadFallbackTimerRef.current);
        reloadFallbackTimerRef.current = null;
      }
      if (skipWaitingReloadTimerRef.current !== null) {
        window.clearTimeout(skipWaitingReloadTimerRef.current);
        skipWaitingReloadTimerRef.current = null;
      }
      isUpdatingRef.current = false;
      if (isMountedRef.current) {
        setIsUpdating(false);
        setCheckStatus('offline');
        setStatusMessage(
          'Sedang offline — hubungkan internet untuk memasang update',
        );
      }
    };

    try {
      const registration = await resolveRegistration(true);
      let hasWaitingSw = Boolean(
        swNeedRefreshRef.current || registration?.waiting,
      );

      if (
        !hasWaitingSw &&
        typeof navigator !== 'undefined' &&
        !navigator.onLine
      ) {
        abortOffline();
        return;
      }

      if (!hasWaitingSw && registration) {
        if (registration.installing) {
          const outcome = await waitForInstallingWorker(
            registration.installing,
          );
          if (
            (outcome === 'installed' &&
              (navigator.serviceWorker.controller || registration.waiting)) ||
            registration.waiting ||
            swNeedRefreshRef.current
          ) {
            hasWaitingSw = true;
          }
        } else if (typeof navigator === 'undefined' || navigator.onLine) {
          try {
            await registration.update();
            if (registration.waiting || swNeedRefreshRef.current) {
              hasWaitingSw = true;
            } else if (registration.installing) {
              const outcome = await waitForInstallingWorker(
                registration.installing,
              );
              if (
                (outcome === 'installed' &&
                  (navigator.serviceWorker.controller ||
                    registration.waiting)) ||
                registration.waiting ||
                swNeedRefreshRef.current
              ) {
                hasWaitingSw = true;
              }
            }
          } catch {
            // Abaikan error SW ringan agar fallback hanya berjalan saat online
          }
        }
        if (hasWaitingSw) {
          swNeedRefreshRef.current = true;
        }
      }

      if (hasWaitingSw) {
        try {
          await updateServiceWorker(true);
        } catch {
          if (typeof navigator !== 'undefined' && !navigator.onLine) {
            abortOffline();
            return;
          }
          await clearAppCachesAndUnregisterSw();
          window.location.reload();
          return;
        }

        if (reloadFallbackTimerRef.current !== null) {
          window.clearTimeout(reloadFallbackTimerRef.current);
        }
        reloadFallbackTimerRef.current = window.setTimeout(() => {
          reloadFallbackTimerRef.current = null;
          const waiting = registrationRef.current?.waiting;
          if (waiting) {
            waiting.postMessage({ type: 'SKIP_WAITING' });
            if (skipWaitingReloadTimerRef.current !== null) {
              window.clearTimeout(skipWaitingReloadTimerRef.current);
            }
            skipWaitingReloadTimerRef.current = window.setTimeout(() => {
              skipWaitingReloadTimerRef.current = null;
              window.location.reload();
            }, 300);
            return;
          }
          if (typeof navigator !== 'undefined' && !navigator.onLine) {
            abortOffline();
            return;
          }
          void clearAppCachesAndUnregisterSw().finally(() => {
            window.location.reload();
          });
        }, RELOAD_FALLBACK_TIMEOUT_MS);
        return;
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        abortOffline();
        return;
      }

      await clearAppCachesAndUnregisterSw();
      window.location.reload();
    } catch {
      if (reloadFallbackTimerRef.current !== null) {
        window.clearTimeout(reloadFallbackTimerRef.current);
        reloadFallbackTimerRef.current = null;
      }
      if (skipWaitingReloadTimerRef.current !== null) {
        window.clearTimeout(skipWaitingReloadTimerRef.current);
        skipWaitingReloadTimerRef.current = null;
      }
      isUpdatingRef.current = false;
      if (isMountedRef.current) {
        setIsUpdating(false);
        setCheckStatus('error');
        setStatusMessage('Gagal memasang update. Silakan muat ulang halaman.');
      }
    }
  }, [
    clearAppCachesAndUnregisterSw,
    resolveRegistration,
    updateServiceWorker,
  ]);

  const dismissPrompt = useCallback(() => {
    if (isUpdatingRef.current) return;
    const token =
      remoteUpdateVersionRef.current ??
      (swNeedRefreshRef.current ? SW_ONLY_UPDATE_TOKEN : null);
    if (token) {
      setDismissedVersion(token);
    }
  }, []);

  const currentUpdateToken =
    remoteUpdateVersion ?? (swNeedRefresh ? SW_ONLY_UPDATE_TOKEN : null);
  const hasUpdate = currentUpdateToken !== null;

  return {
    needRefresh: hasUpdate,
    showPrompt:
      currentUpdateToken !== null && dismissedVersion !== currentUpdateToken,
    isUpdating,
    availableVersion: remoteUpdateVersion,
    checkStatus,
    statusMessage,
    checkForUpdate,
    applyUpdate,
    dismissPrompt,
  };
}
