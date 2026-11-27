# 树莓派到 n8n 的事件接口

本版本预写网关端，不会登录、修改或发布老师的 Railway/n8n。老师提供接收端后再启用 `n8n.enabled`。数据主记录可继续写入 Cloudflare；n8n 接收洗程和连接事件。

## 连接设置

- 使用已发布工作流的 Production Webhook，方法 POST。
- Webhook 使用 Header Auth：Header 名称 `Authorization`，值为 `Bearer ` 后接本次网关专用 token。
- 相同 token 在树莓派的 `GML_N8N_TOKEN` 环境变量保存。它不是网站管理员口令，也不是共享大模型邀请码。
- 模板 `examples/n8n-event-receiver.json` 未激活、不包含凭证。导入后要配置 Webhook 凭证、持久保存事件的 API 地址及其凭证，再进行模拟/实物接入测试。不得直接发布未配置模板。

## 接收的内容

```json
{
  "schema_version": 1,
  "gateway_id": "greenpower-pi-01",
  "device_id": "washer-01",
  "device_name": "1楼洗衣机01",
  "event_id": "每条事件的唯一UUID",
  "event_type": "cycle_suspected_finished",
  "cycle_id": "同一次洗程的唯一UUID",
  "occurred_at_ms": 0,
  "source": "pi_socket128_NOT_identity_verified",
  "inferred": true,
  "delivery": "live",
  "live_alert_eligible": true
}
```

以上仅为字段示意；`occurred_at_ms` 必须是有效的实际事件时间，并非示例中的 0。洗程结束事件还带开始、推定结束和检测时间，以及有效观测的电量和时长。电量字段名为 `observed_energy_kwh`，不是电表累计寄存器。

`source` 明确说明协议报文并无设备身份认证。设备绑定还需现场核对。`cycle_suspected_finished` 是功率规则推定，不能证明门已打开、衣物已取出或洗衣程序无故障。

## n8n 中建议的节点

1. Webhook：认证并接收。
2. Code：校验设备、UUID、事件类型、采集时间。重新检查新鲜度，不只信任上传的 `live_alert_eligible`。
3. HTTP Request：按 `event_id` 幂等写入受保护的事件存储接口。该接口需要单独实现或接入，当前旧网站还没有这一专用事件存储 API。
4. Code：核对存储接口明确返回 `stored: true` 或 `duplicate: true`，且 `event_id` 对应本次事件。
5. Respond to Webhook：持久保存成功后，返回下面的确认。

```json
{"accepted": true, "event_id": "对应本条事件的UUID"}
```

只有 HTTP 200、返回普通字符串或 `{"ok":true}` 都不会清除树莓派的待传队列。模板故意要求先落盘再确认，避免 n8n 说“收到”后数据却丢失。

通知应另接持久事件列表来执行，记录是否已通知。重试相同 `event_id` 不得反复提醒。补传旧事件只入历史，不能重新声称洗衣机刚刚洗完。若自动通知链路涉及第三方接收人，后续需要由你们指定渠道和接收范围。

## 事件类型

| 类型 | 含义 |
|---|---|
| `cycle_started` | 已观察到待机基准后，满足经核对的启动规则 |
| `cycle_suspected_finished` | 活跃洗程回到低功率并满足等待条件，仍是疑似结束 |
| `cycle_interrupted` | 缺失、报文损坏、手动停止数据、时钟变化或程序重启打断观测 |
| `device_offline` | 已建立的数据接收后来中断 |
| `device_recovered` | 再次收到合格报文窗口，不等于瓦数已标定 |

默认 120 秒以内的实时来源事件才具备提醒资格，接收端也应再检查。模拟来源永远不具备实时提醒资格。程序不在此通道接受远程继电器命令。

## AI 日报是后续独立工作流

老师在 n8n 使用 Schedule Trigger，设定 Asia/Shanghai 时区，通过受保护的后端统计接口读取当日使用次数、有效观测电量、时长、缺口和同程序历史。再调用提供的模型 API 生成报告，保存后展示。

本包没有调用任何真实大模型，没有内置共享服务邀请码。大模型失败或 n8n 停机时，树莓派继续本地采集；待传事件保留。模型不负责生成原始瓦数，不直接控制洗衣机供电。
