# 虚拟机真断电持久性验证手册（ADR-018 S2）

> 状态：**脚本与步骤已就绪；真实虚拟机断电尚未执行（未验证）**。本手册不自动创建虚拟机，由人工按以下配置准备 Windows 与 Linux 虚拟机后执行，以验收 ADR-018 门槛（Windows 与 Linux 虚拟机各硬断电 100 次，已确认记录丢失 0 条）。

## 1. 为什么必须用外部宿主机记录 ACK

如果把“已确认写入的编号”写在虚拟机自己的磁盘上，硬断电时账本和确认日志可能同时丢失，从而漏报丢数据。因此测试拆成两端：

- **宿主机控制器**（`scripts/power-cut-host.ts`）：在仅主机（host-only）网段监听 HTTP `/ack`，每收到一条客户机确认便先在**宿主机**落盘 `fsync` 到 `--ack-log`，再返回 HTTP `200`；随后在随机时刻对虚拟机执行**硬断电**（不是 ACPI 软关机）。
- **客户机工作负载与复核器**（`scripts/power-cut-guest.ts`）：
  - `--mode write`：向客户机真实虚拟磁盘上的 ANO 账本持续写入 `task.created` 与 `note.recorded`，**仅在 `Ledger` 返回成功后**把 `{ round, seq, kind, key, eventId, idemKey, payloadSha256 }` 发给宿主机 `/ack`。
  - `--mode verify`：虚拟机重启后读取宿主机导出的 `--ack-file`，重新打开账本，核对每条已确认记录在原始分段和 SQLite 视图中均存在且内容哈希一致、全部分段哈希链完整，并再续写一条新记录重开确认可继续写。

## 2. 所需虚拟机配置（两台）

每台虚拟机最低配置：

| 项目 | Linux 虚拟机 | Windows 虚拟机 |
|---|---|---|
| 操作系统 | Ubuntu 24.04 LTS Server（ext4，默认 `barrier=1`） | Windows 11 Pro 或 Windows Server 2022（NTFS） |
| CPU / 内存 | 2 vCPU / 4 GB RAM | 2 vCPU / 4 GB RAM |
| 虚拟磁盘 | 20 GB 独立虚拟盘（勿回滚快照） | 40 GB 独立虚拟盘（勿回滚快照） |
| 磁盘缓存模式（关键） | **禁止伪造刷盘**：QEMU/KVM 用 `cache=none,aio=native`（VirtIO SCSI/blk，启用 flush）；VirtualBox 勾选 `Use Host I/O Cache = off`（或保持默认真实 flush） | Hyper-V 固定/动态 VHDX（关闭“仅内存写缓存”）；VirtualBox 关闭 `Host I/O Cache`；Windows 磁盘策略保持启用写缓存刷新 |
| 宿主机/客户机网络 | Host-Only 网卡（如宿主机 `192.168.56.1`，客户机 `192.168.56.10`），仅开放 SSH 与宿主机 `18765` 端口 | 同上（OpenSSH Server 已开启，防火墙允许出站访问宿主机 `18765` 端口） |
| 运行时 | Node.js `>= 22.18`（建议 `v24.x`），已检出当前 ANO 仓库并执行 `npm ci --ignore-scripts && npm run build` | 同上 |

**安全与有效性的三条红线**：
1. 断电必须使用**硬断电**命令（`virsh destroy`、`VBoxManage controlvm <vm> poweroff`、`Stop-VM -Name <vm> -TurnOff`），严禁用 `shutdown` / `acpipowerbutton` 软关机。
2. 轮次之间**不得恢复虚拟机快照**；重启后必须挂载断电前的同一块虚拟磁盘，以真实经过 ext4 日志回放或 NTFS 恢复。
3. 必须在隔离测试目录（如 `/var/tmp/ano-powercut-ledger` 或 `C:\ano-powercut-ledger`）中运行，绝不指向真实项目。

## 3. 执行步骤

### 3.1 Linux 虚拟机（以 KVM / `virsh` 为例，100 轮）

1. 在 Linux 虚拟机内检出 ANO 到 `/opt/ano` 并完成 `npm ci --ignore-scripts`，确认免密 SSH `ssh ano@192.168.56.10 true` 可用。
2. 在宿主机运行 100 轮硬断电测试：

```bash
node scripts/power-cut-host.ts \
  --listen-host 192.168.56.1 \
  --listen-port 18765 \
  --ack-log ./powercut-linux-acks.jsonl \
  --rounds 100 \
  --seed 20270102 \
  --max-jitter-ms 50 \
  --out ./powercut-linux-report.json \
  --start-guest-write-cmd 'ssh -f ano@192.168.56.10 "nohup node /opt/ano/scripts/power-cut-guest.ts --mode write --root /var/tmp/ano-powercut --host-ack-url $ANO_POWERCUT_ACK_URL --round $ANO_POWERCUT_ROUND >/var/tmp/pc.log 2>&1 </dev/null &"' \
  --power-cut-cmd 'virsh destroy ano-linux-vm' \
  --boot-and-verify-cmd 'virsh start ano-linux-vm && until ssh -o ConnectTimeout=2 ano@192.168.56.10 true; do sleep 1; done && scp -q "$ANO_POWERCUT_ACK_LOG" ano@192.168.56.10:/var/tmp/acks.jsonl && ssh ano@192.168.56.10 "node /opt/ano/scripts/power-cut-guest.ts --mode verify --root /var/tmp/ano-powercut --ack-file /var/tmp/acks.jsonl --round $ANO_POWERCUT_ROUND"'
```

### 3.2 Windows 虚拟机（以 Hyper-V 或 VirtualBox 为例，100 轮）

1. 在 Windows 虚拟机内检出 ANO 到 `C:\ano` 并完成 `npm ci --ignore-scripts`，开启 OpenSSH Server，确认 `ssh ano@192.168.56.20 hostname` 可用。
2. 将上述命令中的 `--power-cut-cmd` 替换为硬断电命令：
   - Hyper-V：`powershell -Command "Stop-VM -Name ano-win-vm -TurnOff -Force"`（开机改为 `Start-VM -Name ano-win-vm`）
   - VirtualBox：`VBoxManage controlvm ano-win-vm poweroff`（开机改为 `VBoxManage startvm ano-win-vm --type headless`）
3. `--out` 输出 `./powercut-windows-report.json`，`--rounds 100`。

## 4. 通过标准（ADR-018）

Linux 报告与 Windows 报告均需满足：
- `ok === true`
- `roundsCompleted === 100` 且 `roundsPassed === 100`
- `lostConfirmedWrites === 0`
- `failures` 为空数组
- 特别说明：Windows 上目录 `fsync` 不受支持（见 `docs/spikes/S5.md`），Windows 虚拟机实测将直接检验新分段在 NTFS 硬断电下的真实行为；如实记录结果，绝不以模型测试代替。
