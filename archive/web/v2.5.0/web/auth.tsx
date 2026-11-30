import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';

export type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

export interface AuthStatus {
  authenticated: boolean;
  configured?: boolean;
  provider?: 'google' | 'key' | string;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (config: Record<string, any>) => void;
          renderButton: (parent: HTMLElement, options: Record<string, any>) => void;
        };
      };
    };
  }
}

export const authStatusPath = () =>
  new URLSearchParams(location.search).get('preview') === 'google'
    ? '/auth/status?preview=google'
    : '/auth/status';

function getGoogleId() {
  return window.google?.accounts?.id;
}

let googleScriptPromise: Promise<NonNullable<ReturnType<typeof getGoogleId>>> | undefined;

function loadGoogleId() {
  const existing = getGoogleId();
  if (existing) return Promise.resolve(existing);

  googleScriptPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = window.setTimeout(fail, 12000);

    function fail() {
      clearTimeout(timer);
      script.remove();
      googleScriptPromise = undefined;
      reject(new Error('暂时无法加载 Google 登录，请检查网络后重试'));
    }

    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onerror = fail;
    script.onload = () => {
      const id = getGoogleId();
      if (!id) {
        fail();
        return;
      }
      clearTimeout(timer);
      resolve(id);
    };
    document.head.appendChild(script);
  });

  return googleScriptPromise;
}

export function GoogleSignIn({
  api,
  onSuccess,
  layout,
}: {
  api: ApiFn;
  onSuccess: () => void;
  layout: 'pilot' | 'modal';
}) {
  const buttonRef = useRef<HTMLDivElement | null>(null);
  const onSuccessRef = useRef(onSuccess);
  const [ready, setReady] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState('');
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
  }, [onSuccess]);

  useEffect(() => {
    const container = buttonRef.current;
    let alive = true;
    let submitting = false;
    setReady(false);
    setError('');

    async function setup() {
      try {
        const googleId = await loadGoogleId();
        if (!alive || !container) return;

        const { client_id, nonce } = await api('/auth/google/start', 'POST');
        if (!alive) return;

        googleId.initialize({
          client_id,
          nonce,
          ux_mode: 'popup',
          auto_select: false,
          use_fedcm_for_button: false,
          callback: async (res: { credential?: string }) => {
            if (!alive || submitting || !res.credential) return;
            submitting = true;
            setVerifying(true);
            setError('');
            try {
              await api('/auth/google/complete', 'POST', { credential: res.credential });
              if (alive) onSuccessRef.current();
            } catch (e) {
              if (alive) setError((e as Error).message);
            } finally {
              submitting = false;
              if (alive) setVerifying(false);
            }
          },
        });

        googleId.renderButton(container, {
          theme: 'outline',
          size: 'large',
          locale: 'zh-CN',
          width: Math.min(280, container.clientWidth || 240),
        });
        setReady(true);
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    }

    void setup();
    return () => {
      alive = false;
      container?.replaceChildren();
    };
  }, [api, retryCount]);

  return (
    <div className="admin-google-sign-in">
      <p>请使用已获授权的 Google 账号。</p>
      <div ref={buttonRef} aria-label="使用 Google 登录" />
      {!ready && !error && <p role="status">正在加载 Google 登录…</p>}
      {verifying && <p role="status">正在验证账号…</p>}
      {error && (
        <>
          <p role="alert">{error}</p>
          <button
            type="button"
            className={layout === 'pilot' ? 'pilot-button' : 'button'}
            onClick={() => setRetryCount((x) => x + 1)}
          >
            重新加载登录
          </button>
        </>
      )}
    </div>
  );
}

export function AdminLoginForm({
  api,
  status,
  onSuccess,
  layout,
}: {
  api: ApiFn;
  status: AuthStatus | null;
  onSuccess: () => void;
  layout: 'pilot' | 'modal';
}) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!status) {
    return <p role="status">正在检查登录方式…</p>;
  }

  if (!status.configured) {
    return <p role="alert">管理登录暂未配置，请联系网站维护人员。</p>;
  }

  if (status.provider === 'google') {
    return <GoogleSignIn api={api} layout={layout} onSuccess={onSuccess} />;
  }

  return (
    <form
      className={layout === 'pilot' ? 'pilot-form' : undefined}
      onSubmit={async (ev) => {
        ev.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          await api('/auth/login', 'POST', { key });
          setKey('');
          onSuccess();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label>
        管理员访问口令
        <input
          autoFocus
          type="password"
          autoComplete="current-password"
          required
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
      </label>
      <button
        className={layout === 'pilot' ? 'pilot-button pilot-primary' : 'button primary full'}
        disabled={busy}
      >
        {busy ? '验证中…' : '登录'}
        {layout === 'modal' && <ArrowRight size={16} />}
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
