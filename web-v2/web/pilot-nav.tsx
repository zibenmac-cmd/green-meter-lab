import { useState } from 'react';
import {
  Activity, Building2, ChartNoAxesCombined, ChevronDown, Clock3, ClipboardCheck, Gauge,
  LayoutDashboard, Leaf, PanelLeftClose, PanelLeftOpen, Settings, Trophy, Workflow, X, Zap,
} from 'lucide-react';

const primary = [
  { id:'overview', name:'空闲查询', icon:LayoutDashboard },
  { id:'usage', name:'用电统计', icon:ChartNoAxesCombined },
  { id:'cycles', name:'洗程记录', icon:Clock3 },
  { id:'impact', name:'节能统计', icon:Leaf },
  { id:'management', name:'数据管理', icon:Settings },
] as const;

const other = [
  { id:'overview', name:'原版总览', icon:Gauge },
  { id:'monitor', name:'实时波形', icon:Activity },
  { id:'devices', name:'电器用电对比', icon:Zap },
  { id:'campus', name:'楼层与设备', icon:Building2 },
  { id:'effects', name:'节电效果', icon:ClipboardCheck },
  { id:'insights', name:'节电建议', icon:Leaf },
  { id:'community', name:'排行与活动', icon:Trophy },
  { id:'settings', name:'统计设置', icon:Settings },
] as const;

export type PilotSection = typeof primary[number]['id'];
export function pilotSection(): PilotSection {
  return primary.find(item=>'#'+item.id===location.hash)?.id ?? 'overview';
}

type SidebarProps = {
  active: PilotSection;
  compact: boolean;
  mobileOpen: boolean;
  summary: string;
  gatewayOnline: boolean | null;
  toggleCompact: () => void;
  closeMobile: () => void;
  navigate: (section: PilotSection) => void;
};

export default function PilotSidebar({
  active, compact, mobileOpen, summary, gatewayOnline, toggleCompact, closeMobile, navigate,
}: SidebarProps) {
  const [otherOpen,setOtherOpen]=useState(false);
  const expanded=otherOpen && (!compact || mobileOpen);

  return <aside
    id="pilot-sidebar"
    className={`pilot-sidebar${mobileOpen?' pilot-sidebar-open':''}`}
    aria-label="绿电实验室侧栏"
  >
    <div className="pilot-side-head">
      <a className="pilot-brand pilot-side-brand" href="/washer" aria-label="绿电实验室">
        <span><Zap size={21}/></span><strong className="pilot-side-label">绿电实验室</strong>
      </a>
      <button type="button" className="pilot-side-icon pilot-collapse"
        title={compact?'展开侧栏':'收起侧栏'} aria-label={compact?'展开侧栏':'收起侧栏'}
        aria-expanded={!compact} onClick={toggleCompact}>
        {compact?<PanelLeftOpen size={19}/>:<PanelLeftClose size={19}/>}
      </button>
      <button type="button" className="pilot-side-icon pilot-drawer-close"
        aria-label="关闭导航" onClick={closeMobile}><X size={19}/></button>
    </div>
    <nav className="pilot-side-nav" aria-label="主导航">
      <p className="pilot-side-caption pilot-side-label">洗衣机监测</p>
      <ul className="pilot-side-list">
        {primary.map(item=><li key={item.id}>
          <a className="pilot-side-item" href={'#'+item.id} aria-label={item.name} title={item.name}
            aria-current={active===item.id?'location':undefined}
            onClick={e=>{
              if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
              e.preventDefault();
              navigate(item.id);
            }}>
            <item.icon size={19}/><span className="pilot-side-label">{item.name}</span>
          </a>
        </li>)}
      </ul>
      <div className="pilot-side-extra">
        <button type="button" className="pilot-side-item pilot-other-toggle"
          aria-expanded={expanded} aria-controls="pilot-other-links" aria-label="其他功能" title="其他功能"
          onClick={()=>{
            if(compact&&!mobileOpen){toggleCompact();setOtherOpen(true);}
            else setOtherOpen(value=>!value);
          }}>
          <Workflow size={19}/><span className="pilot-side-label">其他功能</span>
          <ChevronDown className="pilot-side-chevron pilot-side-label" size={15}/>
        </button>
        <ul id="pilot-other-links" className="pilot-side-list pilot-other-list" hidden={!expanded}>
          {other.map(item=><li key={item.id}>
            <a className="pilot-side-item" href={'/#'+item.id} onClick={closeMobile}>
              <item.icon size={16}/><span>{item.name}</span>
            </a>
          </li>)}
        </ul>
      </div>
    </nav>
    <div className="pilot-side-status" title={summary}>
      <i className={gatewayOnline===true?'pilot-side-dot pilot-side-dot-online':'pilot-side-dot'} aria-hidden="true"/>
      <span className="pilot-side-label">{summary}</span>
      {compact && !mobileOpen && <span className="pilot-sr-only">{summary}</span>}
    </div>
  </aside>;
}
