import { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';

export type AuthStatus = { authenticated: boolean; configured: boolean; provider?: 'password' | 'google' };
export const authStatusPath = () => new URLSearchParams(location.search).get('preview')==='google' ?
  '/auth/status?preview=google' : '/auth/status';
type Api = (path: string, method?: string, data?: unknown) => Promise<any>;
type SignInProps = { api: Api; status: AuthStatus | null; onSuccess: () => void; layout: 'pilot' | 'modal' };
type GoogleLogin = {
  initialize(options: {
    client_id: string; nonce: string; callback: (result: {credential:string}) => void;
    ux_mode: 'popup'; auto_select: boolean; use_fedcm_for_button: boolean;
  }): void;
  renderButton(element: HTMLElement, options: {theme:'outline'; size:'large'; locale:string; width:number}): void;
};

function googleClient() {
  const context=window as Window & {google?: {accounts?: {id?: GoogleLogin}}};
  return context.google?.accounts?.id;
}

let scriptLoad: Promise<GoogleLogin> | undefined;
function loadGoogle(): Promise<GoogleLogin> {
  const ready=googleClient();
  if(ready)return Promise.resolve(ready);
  scriptLoad ??= new Promise<GoogleLogin>((resolve,reject)=>{
    const script=document.createElement('script');
    const timeout=window.setTimeout(fail,12000);
    function fail() {
      clearTimeout(timeout);
      script.remove();
      scriptLoad=undefined;
      reject(Error('暂时无法加载 Google 登录，请检查网络后重试'));
    }
    script.src='https://accounts.google.com/gsi/client';
    script.async=true;
    script.onerror=fail;
    script.onload=()=>{
      const client=googleClient();
      if(!client){fail();return;}
      clearTimeout(timeout);
      resolve(client);
    };
    document.head.appendChild(script);
  });
  return scriptLoad;
}

function GoogleButton({api,onSuccess,layout}: Omit<SignInProps,'status'>) {
  const container=useRef<HTMLDivElement>(null);
  const callback=useRef(onSuccess);
  const [ready,setReady]=useState(false);
  const [working,setWorking]=useState(false);
  const [error,setError]=useState('');
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{callback.current=onSuccess;},[onSuccess]);
  useEffect(()=>{
    const element=container.current;
    let alive=true;
    let pending=false;
    setReady(false);
    setError('');
    async function initialize() {
      try {
        const client=await loadGoogle();
        if(!alive||!element)return;
        const {client_id,nonce}=await api('/auth/google/start','POST');
        if(!alive)return;
        client.initialize({
          client_id,nonce,ux_mode:'popup',auto_select:false,use_fedcm_for_button:false,
          callback:async result=>{
            if(!alive||pending||!result.credential)return;
            pending=true;setWorking(true);setError('');
            try {
              await api('/auth/google/complete','POST',{credential:result.credential});
              if(alive)callback.current();
            } catch(e) {
              if(alive)setError((e as Error).message);
            } finally {
              pending=false;if(alive)setWorking(false);
            }
          },
        });
        client.renderButton(element,{theme:'outline',size:'large',locale:'zh-CN',width:Math.min(280,element.clientWidth||240)});
        setReady(true);
      } catch(e) {
        if(alive)setError((e as Error).message);
      }
    }
    void initialize();
    return ()=>{alive=false;element?.replaceChildren();};
  },[api,attempt]);
  return <div className="admin-google-sign-in">
    <p>请使用已获授权的 Google 账号。</p>
    <div ref={container} aria-label="使用 Google 登录"/>
    {!ready&&!error&&<p role="status">正在加载 Google 登录…</p>}
    {working&&<p role="status">正在验证账号…</p>}
    {error&&<><p role="alert">{error}</p><button type="button" className={layout==='pilot'?'pilot-button':'button'}
      onClick={()=>setAttempt(value=>value+1)}>重新加载登录</button></>}
  </div>;
}

export default function AdminSignIn({api,status,onSuccess,layout}: SignInProps) {
  const [key,setKey]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  if(!status)return <p role="status">正在检查登录方式…</p>;
  if(!status.configured)return <p role="alert">管理登录暂未配置，请联系网站维护人员。</p>;
  if(status.provider==='google')return <GoogleButton api={api} layout={layout} onSuccess={onSuccess}/>;
  return <form className={layout==='pilot'?'pilot-form':undefined} onSubmit={async e=>{
    e.preventDefault();
    if(busy)return;
    setBusy(true);setError('');
    try {
      await api('/auth/login','POST',{key});
      setKey('');onSuccess();
    } catch(e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }}>
    <label>管理员访问口令<input autoFocus type="password" autoComplete="current-password"
      required value={key} onChange={e=>setKey(e.target.value)}/></label>
    <button className={layout==='pilot'?'pilot-button pilot-primary':'button primary full'} disabled={busy}>
      {busy?'验证中…':'登录'}{layout==='modal'&&<ArrowRight size={16}/>}
    </button>
    {error&&<p role="alert">{error}</p>}
  </form>;
}
