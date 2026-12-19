import './meter-source.css';

export function MeterSource({source}: {source?: string}) {
  const virtual = source === 'simulator';
  const label = virtual ? '虚拟电表' : source === 'meter' ? '真实电表' : source === 'demo' ? '演示数据' : '来源待确认';
  const hint = virtual ? '模拟器生成，不能作为实际用电或机位可用性的依据'
    : source === 'meter' ? '按采集程序的标记识别，读数精度单独显示'
    : source === 'demo' ? '本地演示场景' : '缺少足以判断来源的信息';
  return <span className="meter-source" data-source={source} title={hint}>{label}</span>;
}
