import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  Building2,
  ChartNoAxesCombined,
  ChevronDown,
  ClipboardCheck,
  Clock3,
  Cloud,
  Gauge,
  LayoutDashboard,
  Leaf,
  LockKeyhole,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  Radio,
  Settings,
  Sparkles,
  Trash2,
  Trophy,
  WashingMachine,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import { dayKey } from '../lib/energy-v2.mjs';
import {
  estimatePollingWindowEnergy,
  estimateRemainingEta,
  segmentWasherPhases,
} from '../lib/laundry-v25.mjs';
import { AdminLoginForm, ApiFn, AuthStatus, authStatusPath } from './auth';
import './washer.css';

const SHANGHAI_OFFSET = 8 * 3600 * 1000;

const PILOT_NAV = [
  { id: 'overview', name: '运行概览', icon: LayoutDashboard },
  { id: 'usage', name: '用电统计', icon: ChartNoAxesCombined },
  { id: 'cycles', name: '洗程记录', icon: Clock3 },
  { id: 'management', name: '数据管理', icon: Settings },
] as const;

const OTHER_LINKS = [
  { id: 'overview', name: '原版总览', icon: Gauge },
  { id: 'monitor', name: '实时波形', icon: Activity },
  { id: 'devices', name: '电器用电对比', icon: Zap },
  { id: 'campus', name: '楼层与设备', icon: Building2 },
  { id: 'effects', name: '节电效果', icon: ClipboardCheck },
  { id: 'insights', name: '节电建议', icon: Leaf },
  { id: 'community', name: '排行与活动', icon: Trophy },
  { id: 'settings', name: '统计设置', icon: Settings },
] as const;

const PROGRAM_LABELS: Record<string, string> = {
  quick: '快洗',
  standard: '标准',
  other: '其他',
};

const PHASE_LABELS: Record<string, string> = {
  wash: '洗涤',
  rinse: '漂洗',
  spin: '脱水',
  other: '其他',
};

const STATE_LABELS: Record<string, string> = {
  off: '关闭',
  standby: '空闲待机',
  running: '运行中',
  unknown: '未知',
};

const OUTCOME_LABELS: Record<string, string> = {
  active: '进行中',
  suspected_finished: '疑似结束',
  interrupted: '采集已中断',
  complete: '已结束',
};

export interface WasherUnitSummary {
  device_id: string;
  name: string;
  state: string;
  phase?: string | null;
  heating?: boolean;
  power?: number | null;
  collecting?: boolean;
  gateway_online?: boolean | null;
  last_polled_at?: number | null;
  mode?: string | null;
  eta_text?: string | null;
  today_kwh?: number | null;
  polling_kwh?: number | null;
}

const fmtNum = (n: number | null | undefined, digits = 2) =>
  n == null ? '—' : n.toLocaleString('zh-CN', { maximumFractionDigits: digits });

const fmtHM = (t: number | null | undefined) =>
  t == null
    ? '暂无'
    : new Date(t).toLocaleTimeString('zh-CN', {
        hour12: false,
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        minute: '2-digit',
      });

const fmtFullTime = (t: number | null | undefined) =>
  t == null
    ? '暂无'
    : new Date(t).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });

const fmtAgo = (t: number | null | undefined, nowMs: number) => {
  if (t == null) return '尚未轮询';
  const sec = Math.max(0, Math.round((nowMs - t) / 1000));
  if (sec <= 5) return '刚刚轮询';
  if (sec < 60) return `${sec} 秒前轮询`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前轮询`;
  return `${Math.floor(sec / 3600)} 小时前轮询`;
};

const toLocalDateTimeInput = (t: number) =>
  new Date(t + SHANGHAI_OFFSET).toISOString().slice(0, 19);

const parseLocalDateTime = (s: string) => Date.parse(s + '+08:00');

const fmtDuration = (sec: number) =>
  sec < 60
    ? `${Math.round(sec)} 秒`
    : sec < 3600
      ? `${Math.round(sec / 60)} 分钟`
      : `${fmtNum(sec / 3600, 1)} 小时`;

const energyBasisNote = (energy: any) =>
  energy?.polling_only
    ? `多机轮询抽样估算（占空比 ${Math.round((energy.duty_ratio || 0) * 100)}%）`
    : energy?.reference
      ? '含参考数据'
      : energy?.estimated
        ? '按有功功率估算'
        : '累计电量读数差';

function currentSection() {
  return PILOT_NAV.find((item) => '#' + item.id === location.hash)?.id ?? 'overview';
}

export function demoWasherData(date: string, selectedDevice = 'demo-washer-02') {
  const dayStart = Date.parse(date + 'T00:00:00+08:00');
  const now = dayStart + 18 * 3600 * 1000 + 36 * 60 * 1000;

  const demoUnits: WasherUnitSummary[] = [
    {
      device_id: 'demo-washer-01',
      name: '1号机 · 波轮冷水',
      state: 'standby',
      phase: null,
      power: 2.3,
      collecting: true,
      gateway_online: true,
      last_polled_at: now - 24000,
      mode: 'socket-wifi',
      eta_text: '空闲可洗',
      today_kwh: 0.284,
    },
    {
      device_id: 'demo-washer-02',
      name: '2号机 · 变频滚筒',
      state: 'running',
      phase: 'spin',
      power: 378.5,
      collecting: true,
      gateway_online: true,
      last_polled_at: now - 3000,
      mode: 'socket-wifi',
      eta_text: '预计剩余 4~6 分钟',
      today_kwh: 0.412,
    },
    {
      device_id: 'demo-washer-03',
      name: '3号机 · 标准洗烘',
      state: 'running',
      phase: 'wash',
      power: 162.0,
      collecting: true,
      gateway_online: true,
      last_polled_at: now - 14000,
      mode: 'socket-wifi',
      eta_text: '预计剩余 26~31 分钟',
      today_kwh: 0.195,
    },
  ];

  const activeUnit = demoUnits.find((u) => u.device_id === selectedDevice) || demoUnits[1];
  const startedAt = now - 36 * 60 * 1000;
  const isIdle = activeUnit.state !== 'running';
  const cycleEnd = isIdle ? startedAt + 38 * 60 * 1000 - 3600000 : null;

  const points = Array.from({ length: 36 }, (_, idx) => {
    const first = (isIdle ? startedAt - 3600000 : startedAt) + idx * 60 * 1000;
    const power =
      activeUnit.device_id === 'demo-washer-03'
        ? idx < 12
          ? 158 + 30 * Math.sin(idx * 1.5)
          : 145 + 25 * Math.cos(idx)
        : Math.max(
            12,
            idx === 12
              ? 14
              : (idx < 12 ? 155 : idx < 28 ? 105 : 375) + 32 * Math.sin(idx * 1.4),
          );
    return {
      first,
      last: first + 12000, // 演示 12s 轮询驻留段
      power,
      quality: 'calibrated',
      segment: idx + 1,
    };
  });

  const energy = {
    kwh: activeUnit.today_kwh ?? 0.31,
    polling_kwh: activeUnit.today_kwh ?? 0.31,
    duty_ratio: 0.25,
    covered_seconds: 540,
    missing_seconds: 1620,
    reference: false,
    estimated: true,
    polling_only: true,
  };

  const history = [1, 2, 3].map((n) => ({
    id: `demo-hist-${n}`,
    started_at: dayStart + n * 3 * 3600 * 1000,
    ended_at: dayStart + n * 3 * 3600 * 1000 + (40 + n) * 60 * 1000,
    source: 'rule',
    outcome: 'suspected_finished',
    program: 'standard',
    energy,
    chart: { points: [], truncated: false },
    marks: [],
  }));

  const cycle = {
    id: 'demo-cycle-live',
    started_at: isIdle ? history[2].started_at : startedAt,
    ended_at: isIdle ? history[2].ended_at : cycleEnd,
    source: 'rule',
    outcome: isIdle ? 'suspected_finished' : 'active',
    program: null,
    energy,
    chart: { points, truncated: false },
    marks: [],
  };

  return {
    date,
    now,
    binding: { name: activeUnit.name, device_id: activeUnit.device_id },
    units: demoUnits,
    stats: energy,
    chart: cycle.chart,
    cycle,
    list: [cycle, ...history],
    gateway_online: true,
    collecting: true,
    state: activeUnit.state,
    state_at: now - 120000,
    relay: 'on',
    diagnostic: {
      mode: 'socket-wifi',
      pending: 0,
      collected_at: activeUnit.last_polled_at,
      uploaded_at: activeUnit.last_polled_at,
      reported_at: now - 2000,
    },
    live: {
      timestamp: activeUnit.last_polled_at,
      power: activeUnit.power,
      quality: 'calibrated',
      session_id: 'demo-poll-session',
    },
  };
}

function LaundryFleetStrip({
  units,
  selectedId,
  nowMs,
  onSelect,
  onManage,
  canManage,
}: {
  units: WasherUnitSummary[];
  selectedId: string;
  nowMs: number;
  onSelect: (deviceId: string) => void;
  onManage: () => void;
  canManage: boolean;
}) {
  if (!units.length) return null;

  return (
    <section className="pilot-panel pilot-fleet-panel" aria-label="洗衣房机位总览">
      <div className="pilot-panel-head pilot-fleet-head">
        <div>
          <h2>
            <WashingMachine size={19} /> 洗衣房机位总览
          </h2>
          <p className="pilot-hint">
            共 {units.length} 台机位 · 点击卡片切换查看功率曲线与洗程详情
          </p>
        </div>
        {canManage && (
          <button type="button" className="pilot-button" onClick={onManage}>
            <Settings size={15} /> 管理机位
          </button>
        )}
      </div>

      <div className="pilot-fleet-grid">
        {units.map((unit) => {
          const isSelected = unit.device_id === selectedId;
          const isRunning = unit.state === 'running';
          const isIdle = unit.state === 'standby' || unit.state === 'off';
          const polledSecAgo =
            unit.last_polled_at != null ? Math.max(0, Math.round((nowMs - unit.last_polled_at) / 1000)) : null;
          const justPolled = polledSecAgo !== null && polledSecAgo <= 15;

          const statusBadgeText = isRunning
            ? unit.heating
              ? '加热洗涤中'
              : unit.phase && PHASE_LABELS[unit.phase]
                ? `${PHASE_LABELS[unit.phase]}中`
                : '运行中'
            : isIdle
              ? '空闲可洗'
              : '等待上报';

          const badgeClass = isRunning
            ? unit.phase === 'spin'
              ? 'pilot-unit-badge pilot-unit-spin'
              : 'pilot-unit-badge pilot-unit-running'
            : isIdle
              ? 'pilot-unit-badge pilot-unit-idle'
              : 'pilot-unit-badge';

          return (
            <button
              key={unit.device_id}
              type="button"
              className={`pilot-unit-card${isSelected ? ' pilot-unit-selected' : ''}${justPolled ? ' pilot-unit-polled' : ''}`}
              aria-pressed={isSelected}
              onClick={() => onSelect(unit.device_id)}
            >
              <div className="pilot-unit-top">
                <div>
                  <strong>{unit.name}</strong>
                  <small>{unit.device_id}</small>
                </div>
                <span className={badgeClass}>{statusBadgeText}</span>
              </div>

              <div className="pilot-unit-middle">
                <div className="pilot-unit-power">
                  <span>实时功率</span>
                  <b>{unit.power != null ? `${fmtNum(unit.power, 1)} W` : '—'}</b>
                </div>
                <div className="pilot-unit-eta">
                  <span>状态与预计耗时</span>
                  <b>{unit.eta_text || (isIdle ? '随时可用' : isRunning ? '正在分析洗程' : '暂无读数')}</b>
                </div>
              </div>

              <div className="pilot-unit-foot">
                <span className={justPolled ? 'pilot-poll-tag pilot-poll-fresh' : 'pilot-poll-tag'}>
                  <Radio size={13} />
                  {fmtAgo(unit.last_polled_at, nowMs)}
                </span>
                {unit.polling_kwh != null || unit.today_kwh != null ? (
                  <span className="pilot-unit-kwh">
                    今日 {fmtNum(unit.today_kwh ?? unit.polling_kwh, 3)} kWh
                  </span>
                ) : null}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function PilotSidebar({
  active,
  compact,
  mobileOpen,
  summary,
  gatewayOnline,
  toggleCompact,
  closeMobile,
  navigate,
}: {
  active: string;
  compact: boolean;
  mobileOpen: boolean;
  summary: string;
  gatewayOnline: boolean | null;
  toggleCompact: () => void;
  closeMobile: () => void;
  navigate: (id: string) => void;
}) {
  const [otherOpen, setOtherOpen] = useState(false);
  const showOther = otherOpen && (!compact || mobileOpen);

  return (
    <aside
      id="pilot-sidebar"
      className={`pilot-sidebar${mobileOpen ? ' pilot-sidebar-open' : ''}`}
      aria-label="绿电实验室侧栏"
    >
      <div className="pilot-side-head">
        <a className="pilot-brand pilot-side-brand" href="/washer" aria-label="绿电实验室">
          <span>
            <Zap size={21} />
          </span>
          <strong className="pilot-side-label">绿电实验室</strong>
        </a>
        <button
          type="button"
          className="pilot-side-icon pilot-collapse"
          title={compact ? '展开侧栏' : '收起侧栏'}
          aria-label={compact ? '展开侧栏' : '收起侧栏'}
          aria-expanded={!compact}
          onClick={toggleCompact}
        >
          {compact ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
        </button>
        <button
          type="button"
          className="pilot-side-icon pilot-drawer-close"
          aria-label="关闭导航"
          onClick={closeMobile}
        >
          <X size={19} />
        </button>
      </div>

      <nav className="pilot-side-nav" aria-label="主导航">
        <p className="pilot-side-caption pilot-side-label">洗衣房监测</p>
        <ul className="pilot-side-list">
          {PILOT_NAV.map((item) => (
            <li key={item.id}>
              <a
                className="pilot-side-item"
                href={'#' + item.id}
                aria-label={item.name}
                title={item.name}
                aria-current={active === item.id ? 'location' : undefined}
                onClick={(ev) => {
                  if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                  ev.preventDefault();
                  navigate(item.id);
                }}
              >
                <item.icon size={19} />
                <span className="pilot-side-label">{item.name}</span>
              </a>
            </li>
          ))}
        </ul>

        <div className="pilot-side-extra">
          <button
            type="button"
            className="pilot-side-item pilot-other-toggle"
            aria-expanded={showOther}
            aria-controls="pilot-other-links"
            aria-label="其他功能"
            title="其他功能"
            onClick={() => {
              if (compact && !mobileOpen) {
                toggleCompact();
                setOtherOpen(true);
              } else {
                setOtherOpen((v) => !v);
              }
            }}
          >
            <Workflow size={19} />
            <span className="pilot-side-label">其他功能</span>
            <ChevronDown className="pilot-side-chevron pilot-side-label" size={15} />
          </button>
          <ul
            id="pilot-other-links"
            className="pilot-side-list pilot-other-list"
            hidden={!showOther}
          >
            {OTHER_LINKS.map((item) => (
              <li key={item.id}>
                <a className="pilot-side-item" href={'/#' + item.id} onClick={closeMobile}>
                  <item.icon size={16} />
                  <span>{item.name}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      </nav>

      <div className="pilot-side-status" title={summary}>
        <i
          className={gatewayOnline === true ? 'pilot-side-dot pilot-side-dot-online' : 'pilot-side-dot'}
          aria-hidden="true"
        />
        <span className="pilot-side-label">{summary}</span>
        {compact && !mobileOpen && <span className="pilot-sr-only">{summary}</span>}
      </div>
    </aside>
  );
}

function PilotChart({
  chart,
  start,
  end,
  marks = [],
  bridgePolling = false,
}: {
  chart?: { points: any[]; truncated?: boolean };
  start: number;
  end: number;
  marks?: { timestamp: number; phase: string; auto?: boolean }[];
  bridgePolling?: boolean;
}) {
  if (!chart?.points.length) {
    return (
      <div className="pilot-empty">
        <Activity size={25} />
        <span>该时段暂无功率记录</span>
      </div>
    );
  }

  const points = chart.points;
  const maxPower = Math.max(10, Math.ceil(Math.max(...points.map((p) => p.power)) / 50) * 50);
  const xOf = (t: number) =>
    55 + Math.max(0, Math.min(1, (t - start) / Math.max(1, end - start))) * 678;
  const yOf = (p: number) => 198 - (p / maxPower) * 170;

  return (
    <>
      <svg
        className="pilot-chart"
        role="img"
        aria-label="有功功率曲线，缺失时段断开，轮询间隔以虚线辅助标示"
        viewBox="0 0 756 230"
      >
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => (
          <g key={frac}>
            <line x1={55} x2={733} y1={yOf(frac * maxPower)} y2={yOf(frac * maxPower)} stroke="#dce6dd" />
            <text x={45} y={yOf(frac * maxPower) + 4} textAnchor="end">
              {fmtNum(frac * maxPower, 0)}
            </text>
          </g>
        ))}
        <text x={55} y={16}>
          W
        </text>

        {points.map((pt, idx) => {
          const prev = points[idx - 1];
          const color = pt.quality === 'reference' ? '#9c611d' : '#267258';
          const x1 = xOf(pt.first);
          const x2 = xOf(pt.last);
          const pollGapMs = prev ? pt.first - prev.last : 0;
          const showPollBridge =
            bridgePolling && prev && prev.segment !== pt.segment && pollGapMs > 0 && pollGapMs <= 180000;

          return (
            <g key={`${pt.first}-${pt.segment}-${idx}`}>
              {prev?.segment === pt.segment && (
                <line
                  x1={xOf(prev.last)}
                  y1={yOf(prev.power)}
                  x2={x1}
                  y2={yOf(pt.power)}
                  stroke={color}
                  strokeWidth="2"
                />
              )}
              {showPollBridge && (
                <line
                  x1={xOf(prev.last)}
                  y1={yOf(prev.power)}
                  x2={x1}
                  y2={yOf(pt.power)}
                  stroke="#78ab96"
                  strokeWidth="1.5"
                  strokeDasharray="3 4"
                />
              )}
              {x2 - x1 < 1.5 ? (
                <circle cx={x1} cy={yOf(pt.power)} r="2.4" fill={color} />
              ) : (
                <line
                  x1={x1}
                  y1={yOf(pt.power)}
                  x2={x2}
                  y2={yOf(pt.power)}
                  stroke={color}
                  strokeWidth="2.4"
                />
              )}
              <title>
                {fmtFullTime(pt.first)} · {fmtNum(pt.power, 1)} W
                {pt.quality === 'reference' ? ' · 参考' : ''}
              </title>
            </g>
          );
        })}

        {marks.map((mk) => (
          <g key={`${mk.timestamp}-${mk.phase}`}>
            <line
              x1={xOf(mk.timestamp)}
              x2={xOf(mk.timestamp)}
              y1={28}
              y2={198}
              stroke={mk.auto ? '#2d7a6e' : '#b27333'}
              strokeDasharray={mk.auto ? '3 4' : '4 5'}
            >
              <title>
                {PHASE_LABELS[mk.phase]}（{mk.auto ? '自动识别' : '人工标注'}） · {fmtHM(mk.timestamp)}
              </title>
            </line>
            <text x={Math.min(715, xOf(mk.timestamp) + 4)} y={38} fill={mk.auto ? '#236358' : '#8e571f'}>
              {PHASE_LABELS[mk.phase]}
            </text>
          </g>
        ))}

        {[0, 0.25, 0.5, 0.75, 1].map((frac, idx) => (
          <text
            key={frac}
            x={xOf(start + frac * (end - start))}
            y={224}
            textAnchor={idx === 0 ? 'start' : idx === 4 ? 'end' : 'middle'}
          >
            {fmtHM(start + frac * (end - start))}
          </text>
        ))}
      </svg>
      <p className="pilot-hint">
        绿实线为实测有功功率，橙线为参考功率
        {bridgePolling ? '，浅绿虚线为树莓派多机轮询切换间隔' : '，缺失时段以断线呈现'}。
        {chart.truncated && '此时段图表仅显示前 1,600 个点。'}
      </p>
    </>
  );
}

function FleetManagementForm({
  units,
  binding,
  saveFleet,
}: {
  units: { device_id: string; name: string }[];
  binding: { device_id: string; name: string } | null;
  saveFleet: (nextUnits: { device_id: string; name: string }[], primaryId?: string) => void;
}) {
  const initialList =
    units.length > 0 ? units : binding ? [{ device_id: binding.device_id, name: binding.name }] : [];
  const [items, setItems] = useState<{ device_id: string; name: string }[]>(initialList);
  const [deviceId, setDeviceId] = useState('');
  const [name, setName] = useState('');

  useEffect(() => {
    setItems(
      units.length > 0 ? units : binding ? [{ device_id: binding.device_id, name: binding.name }] : [],
    );
  }, [units, binding]);

  function addUnit(ev: React.FormEvent) {
    ev.preventDefault();
    const id = deviceId.trim();
    const label = name.trim();
    if (!id || !label) return;
    const next = items.some((u) => u.device_id === id)
      ? items.map((u) => (u.device_id === id ? { device_id: id, name: label } : u))
      : [...items, { device_id: id, name: label }];
    setItems(next);
    setDeviceId('');
    setName('');
    saveFleet(next, id);
  }

  function removeUnit(targetId: string) {
    const next = items.filter((u) => u.device_id !== targetId);
    setItems(next);
    if (next.length > 0) saveFleet(next, next[0].device_id);
  }

  function fillThreePreset() {
    const preset = [
      { device_id: 'washer-01', name: '1号机' },
      { device_id: 'washer-02', name: '2号机' },
      { device_id: 'washer-03', name: '3号机' },
    ];
    const merged = [...preset];
    for (const existing of items) {
      if (!merged.some((m) => m.device_id === existing.device_id)) {
        merged.push(existing);
      }
    }
    setItems(merged);
    saveFleet(merged, 'washer-01');
  }

  return (
    <div className="pilot-fleet-manage">
      {items.length > 0 && (
        <ul className="pilot-marks pilot-unit-manage-list">
          {items.map((u) => (
            <li key={u.device_id}>
              <span>
                <strong>{u.name}</strong> · <code>{u.device_id}</code>
              </span>
              {items.length > 1 && (
                <button
                  type="button"
                  className="pilot-button"
                  onClick={() => removeUnit(u.device_id)}
                >
                  <Trash2 size={14} /> 移除
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <form className="pilot-form" onSubmit={addUnit}>
        <label>
          插座设备编号
          <input
            required
            value={deviceId}
            onChange={(e) => setDeviceId(e.target.value)}
            pattern="[A-Za-z0-9][A-Za-z0-9_\x2d]{0,63}"
            placeholder="例如 washer-01"
          />
        </label>
        <label>
          机位显示名称
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={32}
            placeholder="例如 1号机"
          />
        </label>
        <button className="pilot-button pilot-primary">
          <Plus size={15} /> 添加 / 更新机位
        </button>
      </form>

      <div className="pilot-preset-row">
        <button type="button" className="pilot-button" onClick={fillThreePreset}>
          一键登记 1~3 号洗衣机机位
        </button>
      </div>
    </div>
  );
}

function ManualCycleForm({ save }: { save: (payload: any) => void }) {
  return (
    <form
      className="pilot-form"
      onSubmit={(ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget);
        save({
          action: 'create',
          started_at: parseLocalDateTime(String(fd.get('start'))),
          ended_at: parseLocalDateTime(String(fd.get('end'))),
        });
      }}
    >
      <label>
        开始时间（UTC+8）
        <input type="datetime-local" name="start" required step="1" />
      </label>
      <label>
        结束时间（UTC+8）
        <input type="datetime-local" name="end" required step="1" />
      </label>
      <button className="pilot-button pilot-primary">添加洗程</button>
    </form>
  );
}

function CycleLabels({ cycle, save }: { cycle: any; save: (payload: any) => void }) {
  const [program, setProgram] = useState(cycle.program ?? '');

  function handleAddPhase(ev: React.FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget);
    save({
      action: 'phase',
      cycle_id: cycle.id,
      timestamp: parseLocalDateTime(String(fd.get('time'))),
      phase: fd.get('phase'),
    });
  }

  return (
    <div className="pilot-labels">
      <form
        className="pilot-form"
        onSubmit={(ev) => {
          ev.preventDefault();
          save({ action: 'program', cycle_id: cycle.id, program: program || null });
        }}
      >
        <label>
          所选程序
          <select value={program} onChange={(e) => setProgram(e.target.value)}>
            <option value="">未知</option>
            {Object.entries(PROGRAM_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button className="pilot-button">保存程序</button>
      </form>

      <form className="pilot-form" onSubmit={handleAddPhase}>
        <label>
          阶段开始（UTC+8）
          <input
            name="time"
            type="datetime-local"
            min={toLocalDateTimeInput(cycle.started_at)}
            max={cycle.ended_at ? toLocalDateTimeInput(cycle.ended_at) : undefined}
            step="1"
            required
          />
        </label>
        <label>
          阶段
          <select name="phase">
            {Object.entries(PHASE_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button className="pilot-button">保存阶段</button>
      </form>

      {cycle.marks.length > 0 && (
        <ul className="pilot-marks">
          {cycle.marks.map((mk: { timestamp: number; phase: string }) => (
            <li key={mk.timestamp}>
              <span>
                {fmtHM(mk.timestamp)} {PHASE_LABELS[mk.phase]}
              </span>
              <button
                className="pilot-button"
                onClick={() =>
                  save({ action: 'phase', cycle_id: cycle.id, timestamp: mk.timestamp, phase: null })
                }
              >
                移除
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function WasherPilot({ api }: { api: ApiFn }) {
  const today = dayKey(Date.now());
  const [date, setDate] = useState<string>(today);
  const [mode, setMode] = useState<'real' | 'demo'>('real');
  const [auth, setAuth] = useState(false);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [showLogin, setShowLogin] = useState(false);
  const [serverData, setServerData] = useState<any>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [section, setSection] = useState<string>(currentSection);
  const [compact, setCompact] = useState(() => localStorage.getItem('gml-washer-compact') === '1');
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const shouldFocusRef = useRef(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [selectedCycleId, setSelectedCycleId] = useState('');
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);

  const isDemo = mode === 'demo';
  const isManagement = section === 'management' && auth && !isDemo;
  const needsLoginPanel = !auth && !isDemo && (showLogin || section === 'management');

  useEffect(() => {
    const syncSection = () => setSection(currentSection());
    window.addEventListener('popstate', syncSection);
    window.addEventListener('hashchange', syncSection);
    return () => {
      window.removeEventListener('popstate', syncSection);
      window.removeEventListener('hashchange', syncSection);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem('gml-washer-compact', compact ? '1' : '0');
  }, [compact]);

  useEffect(() => {
    if (location.hash !== '#' + section) return;
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById(section);
      if (shouldFocusRef.current) el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: 'start' });
      shouldFocusRef.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [section, isManagement, needsLoginPanel]);

  useEffect(() => {
    if (!mobileOpen) return;
    const mq = window.matchMedia('(min-width: 861px)');
    const frame = requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('.pilot-drawer-close')?.focus(),
    );
    const onResize = () => {
      if (mq.matches) setMobileOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setMobileOpen(false);
        menuBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    mq.addEventListener('change', onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown);
      mq.removeEventListener('change', onResize);
    };
  }, [mobileOpen]);

  useEffect(() => {
    let alive = true;
    api(authStatusPath())
      .then((res) => {
        if (alive) {
          setAuth(res.authenticated);
          setAuthStatus(res);
        }
      })
      .catch(() => {
        if (alive) setError('暂时无法连接网站后端');
      })
      .finally(() => {
        if (alive) setLoadingAuth(false);
      });
    return () => {
      alive = false;
    };
  }, [api]);

  useEffect(() => {
    if (!auth || mode === 'demo') return;
    let alive = true;
    let inFlight = false;
    let nextFullAt = 0;
    let lastCycleUpdate: any;
    const query = new URLSearchParams({
      date,
      ...(selectedDeviceId ? { device: selectedDeviceId } : {}),
      ...(selectedCycleId ? { cycle: selectedCycleId } : {}),
    });

    async function poll() {
      if (inFlight) return;
      inFlight = true;
      try {
        let full = Date.now() >= nextFullAt;
        let res = await api('/pilot?' + query + (full ? '' : '&live=1'));
        if (!full && res.last_cycle_update !== lastCycleUpdate) {
          full = true;
          res = await api('/pilot?' + query);
        }
        if (full) nextFullAt = Date.now() + 60000;
        lastCycleUpdate = res.last_cycle_update;
        if (alive) {
          setServerData((prev: any) =>
            full || !prev || prev.binding?.device_id !== res.binding?.device_id
              ? res
              : { ...prev, ...res },
          );
          setError('');
        }
      } catch (e) {
        nextFullAt = 0;
        if (alive) {
          setServerData(null);
          setError((e as Error).message);
        }
      } finally {
        inFlight = false;
      }
    }

    void poll();
    const timer = setInterval(poll, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [api, auth, mode, date, selectedDeviceId, selectedCycleId, tick]);

  async function runAction(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const data: any = isDemo
    ? demoWasherData(date, selectedDeviceId || 'demo-washer-02')
    : auth
      ? serverData
      : null;
  const binding = data?.binding;
  const units: WasherUnitSummary[] = data?.units ?? [];
  const dailyStats = data?.date === date ? data?.stats : undefined;
  const cycle = data?.cycle;
  const diagnostic = data?.diagnostic;
  const isCurrentDateLoaded = data?.date === date;
  const dayStart = Date.parse(date + 'T00:00:00+08:00');
  const nowMs = data?.now ?? Date.now();
  const stateKey = data?.state ?? 'unknown';
  const isPollingMode = diagnostic?.mode === 'socket-wifi' || dailyStats?.polling_only;

  // 自适应阶段识别与 ETA 预测（兼容连续流与稀疏轮询）
  const phaseAnalysis = useMemo(() => {
    const pts = cycle?.chart?.points?.length ? cycle.chart.points : data?.chart?.points || [];
    if (!pts.length) return { currentPhase: null, heating: false, autoMarks: [] };
    const startRef = cycle?.started_at ?? pts[0].first;
    const endRef = cycle?.outcome === 'active' ? null : (cycle?.ended_at ?? null);
    return segmentWasherPhases(pts, startRef, endRef);
  }, [cycle, data?.chart]);

  const etaPrediction = useMemo(() => {
    if (!cycle || cycle.outcome !== 'active') return null;
    return estimateRemainingEta(cycle, data?.list || [], phaseAnalysis.currentPhase, nowMs);
  }, [cycle, data?.list, phaseAnalysis.currentPhase, nowMs]);

  // 当前图表点集的轮询抽样外推估算兜底（若后端已算好 polling_kwh 则直接使用）
  const frontendPollEst = useMemo(() => {
    const pts = data?.chart?.points || [];
    if (!pts.length) return null;
    const pseudoRows = pts.flatMap((p: any) => [
      { timestamp: p.first, power: p.power, session_id: `seg-${p.segment}` },
      ...(p.last > p.first ? [{ timestamp: p.last, power: p.power, session_id: `seg-${p.segment}` }] : []),
    ]);
    return estimatePollingWindowEnergy(pseudoRows, dayStart, dayStart + 86400000);
  }, [data?.chart, dayStart]);

  const pollingEstimatedKwh =
    dailyStats?.polling_kwh ??
    (frontendPollEst?.hasPollingGaps ? frontendPollEst.extrapolatedKwh : null);
  const pollingDutyRatio = dailyStats?.duty_ratio ?? frontendPollEst?.dutyRatio ?? null;

  const gatewayText =
    data?.gateway_online == null ? '未知' : data.gateway_online ? '在线' : '离线';
  const relayText =
    data?.relay === 'on' ? '供电中' : data?.relay === 'off' ? '已断电' : '未知';
  const collectedAt = diagnostic?.collected_at ?? data?.live?.timestamp;
  const uploadedAt = diagnostic?.uploaded_at ?? data?.last_cloud_reading_at;
  const collectStatusText = data?.collecting
    ? isPollingMode
      ? `轮询采集中（${fmtAgo(collectedAt, nowMs)}）`
      : '读数正常'
    : collectedAt
      ? '读数中断'
      : '等待读数';

  const manualLatestMark =
    data?.state === 'running' && cycle?.outcome === 'active' && cycle?.marks?.length
      ? cycle.marks.at(-1)
      : null;

  const currentPhaseText = manualLatestMark
    ? `${PHASE_LABELS[manualLatestMark.phase]}（人工标注）`
    : data?.state === 'running' && phaseAnalysis.currentPhase
      ? `${phaseAnalysis.heating ? '加热洗涤' : PHASE_LABELS[phaseAnalysis.currentPhase]}（自动识别）`
      : null;

  const effectiveCycleMarks =
    cycle?.marks?.length > 0 ? cycle.marks : (phaseAnalysis.autoMarks ?? []);

  const sidebarSummary = isDemo
    ? '正在查看多机演示'
    : data?.gateway_online == null
      ? '树莓派状态未知'
      : '树莓派' + gatewayText;

  function navigate(target: string) {
    setMobileOpen(false);
    setMessage('');
    setShowLogin(false);
    if (target === 'management' && isDemo) setMode('real');
    if (location.hash !== '#' + target) {
      history.pushState(null, '', '#' + target);
    }
    if (target === section) {
      const el = document.getElementById(target);
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: 'start' });
    } else {
      shouldFocusRef.current = true;
      setSection(target);
    }
  }

  function closeMobile() {
    setMobileOpen(false);
    menuBtnRef.current?.focus();
  }

  function selectUnit(deviceId: string) {
    setSelectedDeviceId(deviceId);
    setSelectedCycleId('');
    setMessage('');
    setTick((x) => x + 1);
  }

  function saveCycleUpdate(payload: any) {
    void runAction(async () => {
      const res = await api('/pilot/cycle', 'POST', {
        ...payload,
        device_id: binding?.device_id,
      });
      setSelectedCycleId(res.id);
      setTick((x) => x + 1);
      setMessage('洗程记录已保存');
    });
  }

  function switchMode(nextMode: 'real' | 'demo') {
    setMode(nextMode);
    setShowLogin(false);
    setSelectedCycleId('');
    setSelectedDeviceId('');
    setError('');
    setMessage('');
    if (section === 'management') navigate('overview');
  }

  const displayKwh =
    dailyStats?.kwh != null && dailyStats.kwh > 0
      ? dailyStats.kwh
      : pollingEstimatedKwh ?? dailyStats?.kwh;

  return (
    <div className={`pilot-shell${compact ? ' pilot-shell-compact' : ''}`}>
      <PilotSidebar
        active={section}
        compact={compact}
        mobileOpen={mobileOpen}
        summary={sidebarSummary}
        gatewayOnline={isDemo ? true : (data?.gateway_online ?? null)}
        toggleCompact={() => setCompact((v) => !v)}
        closeMobile={closeMobile}
        navigate={navigate}
      />

      {mobileOpen && (
        <button
          type="button"
          className="pilot-drawer-backdrop"
          aria-label="关闭侧栏"
          onClick={closeMobile}
        />
      )}

      <div className="pilot-content">
        <header className="pilot-header">
          <div className="pilot-container pilot-header-inner">
            <div className="pilot-mobile-brand">
              <button
                type="button"
                ref={menuBtnRef}
                className="pilot-side-icon"
                aria-label="打开导航"
                aria-controls="pilot-sidebar"
                aria-expanded={mobileOpen}
                onClick={() => setMobileOpen(true)}
              >
                <Menu size={21} />
              </button>
              <a className="pilot-brand" href="/washer" aria-label="洗衣房监测首页">
                绿电实验室
              </a>
            </div>
            <div className="pilot-actions">
              <button
                className="pilot-button"
                onClick={() => switchMode(isDemo ? 'real' : 'demo')}
              >
                {isDemo ? '查看真实记录' : '查看多机演示'}
              </button>
              {!auth && !isDemo && section !== 'management' && (
                <button className="pilot-button" onClick={() => setShowLogin(!showLogin)}>
                  <LockKeyhole size={15} />
                  登录
                </button>
              )}
            </div>
          </div>
        </header>

        <main className="pilot-container pilot-main" aria-busy={loadingAuth}>
          {isDemo && <p className="pilot-banner">演示模式 · 模拟 1 台树莓派轮询 3 台洗衣房机位</p>}
          {error && (
            <p className="pilot-banner pilot-error" role="alert">
              {error}
            </p>
          )}
          {message && (
            <p className="pilot-banner" role="status">
              {message}
            </p>
          )}

          {needsLoginPanel && (
            <section
              id={section === 'management' ? 'management' : undefined}
              tabIndex={-1}
              className="pilot-panel pilot-anchor"
            >
              <h2>
                <LockKeyhole size={17} /> 管理登录
              </h2>
              <AdminLoginForm
                api={api}
                status={authStatus}
                layout="pilot"
                onSuccess={() => {
                  setAuth(true);
                  setShowLogin(false);
                }}
              />
            </section>
          )}

          <div
            className="pilot-page-title pilot-anchor"
            id={isManagement ? 'management' : 'overview'}
            tabIndex={-1}
          >
            <div>
              <h1>{isManagement ? '洗衣房监测管理' : '洗衣房用电监测'}</h1>
              <p>
                {binding
                  ? `当前查看：${binding.name} · ${binding.device_id}`
                  : '洗衣房多机位智能插座监测与阶段识别'}
              </p>
            </div>
          </div>

          {!isManagement && units.length > 0 && (
            <LaundryFleetStrip
              units={units}
              selectedId={binding?.device_id ?? selectedDeviceId}
              nowMs={nowMs}
              onSelect={selectUnit}
              onManage={() => navigate('management')}
              canManage={auth && !isDemo}
            />
          )}

          {isManagement ? (
            <>
              <section className="pilot-panel">
                <h2>洗衣房机位管理</h2>
                <p className="pilot-hint">
                  同时兼容「方案 1 · 树莓派开热点并发连接多插座」与「方案 2 · 单网卡分时轮询多插座」。每个插座在「树莓派接入」中领取独立采集密钥。
                </p>
                <FleetManagementForm
                  units={units.map((u) => ({ device_id: u.device_id, name: u.name }))}
                  binding={binding ?? null}
                  saveFleet={(nextUnits, primaryId) =>
                    void runAction(async () => {
                      const primary =
                        nextUnits.find((u) => u.device_id === primaryId) || nextUnits[0];
                      await api('/pilot/binding', 'PUT', {
                        device_id: primary.device_id,
                        name: primary.name,
                        units: nextUnits,
                      });
                      setSelectedDeviceId(primary.device_id);
                      setSelectedCycleId('');
                      setTick((x) => x + 1);
                      setMessage(`已保存 ${nextUnits.length} 台洗衣房机位配置`);
                    })
                  }
                />
              </section>

              <section className="pilot-panel">
                <h2>
                  <Cloud size={19} /> 上传与轮询诊断（{binding?.name ?? '当前机位'}）
                </h2>
                <dl className="pilot-metrics">
                  <div>
                    <dt>树莓派</dt>
                    <dd>{gatewayText}</dd>
                  </div>
                  <div>
                    <dt>最后采集</dt>
                    <dd>{fmtFullTime(collectedAt)}</dd>
                  </div>
                  <div>
                    <dt>最后成功上传</dt>
                    <dd>{fmtFullTime(uploadedAt)}</dd>
                  </div>
                  <div>
                    <dt>待补传读数</dt>
                    <dd>
                      {diagnostic ? fmtNum(diagnostic.pending, 0) + ' 条' : '未上报'}
                      {diagnostic && !data?.gateway_online && <small>上次报告</small>}
                    </dd>
                  </div>
                  <div>
                    <dt>最后网关报告</dt>
                    <dd>{fmtFullTime(diagnostic?.reported_at)}</dd>
                  </div>
                </dl>
                <p className="pilot-hint">
                  {collectStatusText}。
                  {diagnostic?.mode === 'pi-hotspot'
                    ? '方案 1 · 树莓派开热点（多插座并发直连，0 轮询盲区）'
                    : diagnostic?.mode === 'socket-wifi'
                      ? '方案 2 · 树莓派分时轮询连接各插座热点'
                      : '联网方案未上报'}
                  。
                </p>
              </section>

              {binding && (
                <section className="pilot-panel">
                  <h2>补记洗程（{binding.name}）</h2>
                  <p className="pilot-hint">
                    按现场记录填写开始和结束时间。保存后可为洗程标注程序和阶段。
                  </p>
                  <ManualCycleForm save={saveCycleUpdate} />
                </section>
              )}
            </>
          ) : (
            <>
              <section className="pilot-hero" aria-label="运行与用电概览">
                <div className="pilot-hero-state">
                  <span className="pilot-overline">
                    <WashingMachine size={17} /> {binding ? `${binding.name} · 运行状态` : '当前运行状态'}
                  </span>
                  <strong>
                    <i className={stateKey === 'running' ? 'pilot-active' : ''} />
                    {STATE_LABELS[stateKey]}
                  </strong>
                  <p>
                    {data?.state_at
                      ? `${isDemo ? '多机演示' : '规则判断'} · ${fmtAgo(collectedAt ?? data.state_at, nowMs)}`
                      : '等待有效状态上报'}
                  </p>
                  {currentPhaseText && (
                    <p className="pilot-phase-pill">
                      <Sparkles size={14} /> 当前阶段 · {currentPhaseText}
                    </p>
                  )}
                  {etaPrediction && (
                    <p className="pilot-eta-line">
                      {etaPrediction.ready ? `⏱ ${etaPrediction.text}（${etaPrediction.matchedMode}）` : etaPrediction.note}
                    </p>
                  )}
                </div>

                <div className="pilot-hero-energy">
                  <span className="pilot-overline">
                    <Zap size={17} /> {date === today ? '今日用电' : '当日用电'}
                  </span>
                  <strong>
                    {fmtNum(displayKwh, 3)} <small>kWh</small>
                  </strong>
                  <p>
                    {displayKwh == null
                      ? '暂无可统计区间'
                      : dailyStats?.kwh == null || (dailyStats.kwh === 0 && pollingEstimatedKwh)
                        ? `分时轮询抽样估算（占空比 ${Math.round((pollingDutyRatio || 0) * 100)}%）`
                        : energyBasisNote(dailyStats)}
                  </p>
                  {pollingEstimatedKwh != null &&
                    dailyStats?.kwh != null &&
                    dailyStats.kwh > 0 &&
                    Math.abs(pollingEstimatedKwh - dailyStats.kwh) > 0.002 && (
                      <p className="pilot-eta-line">
                        轮询抽样折算：{fmtNum(pollingEstimatedKwh, 3)} kWh
                      </p>
                    )}
                </div>

                <div className="pilot-hero-live">
                  <span>
                    树莓派 <b>{gatewayText}</b>
                  </span>
                  <span>
                    插座供电 <b>{relayText}</b>
                  </span>
                  <span>
                    有功功率{' '}
                    <b>
                      {data?.collecting || (collectedAt && nowMs - collectedAt < 180000)
                        ? fmtNum(data?.live?.power, 1) + ' W'
                        : '—'}
                      {data?.live?.quality === 'reference' ? '（参考）' : ''}
                    </b>
                  </span>
                  <span>
                    联网模式{' '}
                    <b>
                      {diagnostic?.mode === 'pi-hotspot'
                        ? '热点并发'
                        : diagnostic?.mode === 'socket-wifi'
                          ? '分时轮询'
                          : '—'}
                    </b>
                  </span>
                </div>
              </section>

              {!auth && !isDemo && !loadingAuth && !needsLoginPanel && (
                <div className="pilot-panel pilot-access">
                  <div>
                    <h2>查看真实记录</h2>
                    <p className="pilot-hint">登录后查看洗衣房各机位实时数据，或先打开多机演示。</p>
                  </div>
                  <button
                    className="pilot-button pilot-primary"
                    onClick={() => setShowLogin(true)}
                  >
                    登录查看 <ArrowRight size={16} />
                  </button>
                </div>
              )}

              {auth && !isDemo && data && !binding && (
                <div className="pilot-panel pilot-access">
                  <div>
                    <h2>还未登记洗衣机机位</h2>
                    <p className="pilot-hint">登记插座设备编号后即可查看多机位状态与用电记录。</p>
                  </div>
                  <button
                    className="pilot-button pilot-primary"
                    onClick={() => navigate('management')}
                  >
                    去登记机位 <ArrowRight size={16} />
                  </button>
                </div>
              )}

              <section className="pilot-panel pilot-anchor" id="usage" tabIndex={-1}>
                <div className="pilot-panel-head">
                  <div>
                    <h2>
                      <Activity size={19} /> 用电统计{binding ? ` · ${binding.name}` : ''}
                    </h2>
                    <p className="pilot-hint">有功功率曲线（自适应兼容连续直连与分时轮询）</p>
                  </div>
                  <label className="pilot-date">
                    用电日期
                    <input
                      aria-label="用电日期"
                      type="date"
                      required
                      max={today}
                      value={date}
                      onChange={(e) => {
                        if (e.target.value) setDate(e.target.value);
                      }}
                    />
                  </label>
                </div>

                {dailyStats && (
                  <div className="pilot-panel-head pilot-usage-meta">
                    <p className="pilot-hint">
                      {date === today ? '今日' : '当日'}实测累计{' '}
                      <strong>{fmtNum(dailyStats.kwh, 3)} kWh</strong>
                      {pollingEstimatedKwh != null && (
                        <>
                          {' · '}轮询抽样估算{' '}
                          <strong>{fmtNum(pollingEstimatedKwh, 3)} kWh</strong>
                          {pollingDutyRatio != null && (
                            <span>（驻留占空比 {Math.round(pollingDutyRatio * 100)}%）</span>
                          )}
                        </>
                      )}
                    </p>
                    <div className="pilot-actions">
                      <span className="pilot-badge">
                        {isPollingMode
                          ? '分时轮询采样'
                          : dailyStats.missing_seconds > 0
                            ? `缺失 ${fmtDuration(dailyStats.missing_seconds)}`
                            : '记录完整'}
                      </span>
                      {auth && !isDemo && binding && (
                        <button className="pilot-button" onClick={() => setTick((x) => x + 1)}>
                          更新曲线
                        </button>
                      )}
                    </div>
                  </div>
                )}

                <PilotChart
                  chart={isCurrentDateLoaded ? data?.chart : undefined}
                  start={dayStart}
                  end={dayStart + 86400000}
                  bridgePolling={Boolean(isPollingMode || frontendPollEst?.hasPollingGaps)}
                />

                {dailyStats && (
                  <p className="pilot-hint">
                    实测驻留覆盖 {fmtDuration(dailyStats.covered_seconds)} · 最近轮询采集{' '}
                    {fmtFullTime(collectedAt)}
                  </p>
                )}
              </section>
            </>
          )}

          {(binding || !isManagement) && (
            <section className="pilot-panel pilot-anchor" id="cycles" tabIndex={-1}>
              <div className="pilot-panel-head">
                <h2>
                  <Clock3 size={19} /> 洗程记录{binding ? ` · ${binding.name}` : ''}
                </h2>
                {!!data?.list?.length && (
                  <select
                    aria-label="选择洗程"
                    value={selectedCycleId || cycle?.id || ''}
                    onChange={(e) => setSelectedCycleId(e.target.value)}
                  >
                    {data.list.map((item: any) => (
                      <option key={item.id} value={item.id}>
                        {fmtFullTime(item.started_at)} · {OUTCOME_LABELS[item.outcome]}
                      </option>
                    ))}
                    {cycle && !data.list.some((item: any) => item.id === cycle.id) && (
                      <option value={cycle.id}>{fmtFullTime(cycle.started_at)}</option>
                    )}
                  </select>
                )}
              </div>

              {cycle ? (
                <>
                  <dl className="pilot-metrics">
                    <div>
                      <dt>开始</dt>
                      <dd>{fmtFullTime(cycle.started_at)}</dd>
                    </div>
                    <div>
                      <dt>结束 / 预计剩余</dt>
                      <dd>
                        {cycle.ended_at
                          ? fmtFullTime(cycle.ended_at)
                          : etaPrediction?.ready
                            ? etaPrediction.text
                            : '进行中'}
                        {!cycle.ended_at && etaPrediction && !etaPrediction.ready && (
                          <small>{etaPrediction.note}</small>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>洗程状态</dt>
                      <dd>
                        {OUTCOME_LABELS[cycle.outcome]}
                        <small>{cycle.source === 'manual' ? '人工记录' : '规则推断'}</small>
                      </dd>
                    </div>
                    <div>
                      <dt>记录用电</dt>
                      <dd>
                        {fmtNum(cycle.energy.kwh ?? cycle.energy.polling_kwh, 3)} kWh
                        <small>
                          {cycle.energy.kwh == null && cycle.energy.polling_kwh == null
                            ? '暂无可统计区间'
                            : energyBasisNote(cycle.energy)}
                        </small>
                      </dd>
                    </div>
                    <div>
                      <dt>当前 / 识别阶段</dt>
                      <dd>
                        {cycle.program
                          ? PROGRAM_LABELS[cycle.program]
                          : phaseAnalysis.currentPhase
                            ? PHASE_LABELS[phaseAnalysis.currentPhase]
                            : effectiveCycleMarks.length
                              ? effectiveCycleMarks.map((m: any) => PHASE_LABELS[m.phase]).join(' → ')
                              : '未知'}
                        <small>
                          {cycle.marks.length > 0
                            ? '人工标注'
                            : effectiveCycleMarks.length > 0
                              ? '功率波形自动切分'
                              : '等待更多采样点'}
                        </small>
                      </dd>
                    </div>
                  </dl>

                  <PilotChart
                    chart={cycle.chart}
                    start={cycle.started_at}
                    end={Math.min(cycle.ended_at ?? nowMs, cycle.started_at + 86400000)}
                    marks={effectiveCycleMarks}
                    bridgePolling={Boolean(isPollingMode || frontendPollEst?.hasPollingGaps)}
                  />

                  <p className="pilot-hint">
                    阶段切分：{' '}
                    {effectiveCycleMarks.length
                      ? effectiveCycleMarks
                          .map(
                            (mk: any) =>
                              `${fmtHM(mk.timestamp)} ${PHASE_LABELS[mk.phase]}${mk.auto ? '（自动）' : '（人工）'}`,
                          )
                          .join(' → ')
                      : '积累阶段跳变后自动显示'}
                  </p>

                  {isManagement && (
                    <CycleLabels
                      key={cycle.id + ':' + cycle.program}
                      cycle={cycle}
                      save={saveCycleUpdate}
                    />
                  )}
                </>
              ) : (
                <p className="pilot-hint">
                  暂无完整洗程。可在管理区按实际开始和结束时间补记。
                </p>
              )}
            </section>
          )}

          {isManagement && (
            <section className="pilot-panel pilot-admin-links">
              <h2>接入与样本</h2>
              <a className="pilot-button" href="/?admin=1#data">
                <Plug size={16} />
                树莓派接入与 CSV
              </a>
              <a className="pilot-button" href="/?admin=1#learning">
                <ArrowDownToLine size={16} />
                波形样本与标注
              </a>
              <button
                className="pilot-button"
                onClick={() =>
                  void runAction(async () => {
                    await api('/auth/logout', 'POST');
                    setAuth(false);
                    setServerData(null);
                    navigate('overview');
                  })
                }
              >
                退出登录
              </button>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
