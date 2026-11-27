export const PUBLIC_WEBSITE='https://um-sdg-greenpower.pages.dev';
const LEGACY_HOST='green-meter-lab-v2.ziben-mac.workers.dev';

export function publicAddressRedirect(request){
  const url=new URL(request.url);
  // Keep legacy collection endpoints working. Service-bound requests retain
  // their pages.dev origin and therefore never enter this redirect branch.
  if(url.hostname!==LEGACY_HOST||!['GET','HEAD'].includes(request.method)||url.pathname.startsWith('/api/'))return null;
  const target=new URL(url.pathname+url.search,PUBLIC_WEBSITE);
  return new Response(null,{status:302,headers:{Location:target.href,'Cache-Control':'no-store'}});
}
