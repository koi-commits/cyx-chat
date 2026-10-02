# cyx-chat · 放行扫码页 :3099 入站 —— **只放 Tailscale，不放本地子网**
#
# 为什么需要它：扫码页（memory/qr-serve.js）原来只听 127.0.0.1，人不在电脑前就打不开 ——
#   而"被顶号"恰恰最爱发生在人不在电脑前的时候（09-28 当天 07:23 顶号、12:31 才处理，
#   中间 5 小时 cyx 全程哑着）。②「随手救」就是把这张页面递到手机上。
#
# ⚠️ 与 cyx-physio 的 8090/15801 规则**刻意不同**：那两条有 LocalSubnet，这条**没有**。
#   理由：这张页面上挂着的是 QR 登录 token，**等同于登录凭据** —— 谁先扫谁就登进 cyx 的号。
#   放进 LocalSubnet = 宿舍/校园 WiFi 上任何一台设备都能打开这张码 ⇒ 等于把号挂在网上等人扫。
#   所以只放 Tailscale 的 CGNAT 网段 100.64.0.0/10 —— 那个网段里只有 lzt 自己的设备。
#
# Profile 用 Any 而不是 Private：Tailscale 网卡当前是 Private，但这个判定随系统环境可能变，
#   用 Any 免得哪天网络配置一变、规则悄悄失效（"以为开着其实没开"是这类规则最坏的失败形态）。
#   真正收窄暴露面的是 **RemoteAddress 这个过滤器**，不是 Profile。它同时挡得住伪造源地址：
#   TCP 三次握手要求对方能收到我们的 SYN-ACK，伪造的 100.64.x.x 源地址收不到。
#
# 运行：右键 PowerShell →「以管理员身份运行」→ 执行本脚本。

$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "[!] 需要管理员权限。请右键 PowerShell → 以管理员身份运行，再执行本脚本。" -ForegroundColor Red
    exit 1
}

$name = 'cyx-chat-qr-3099'
$remote = @('100.64.0.0/10')

$existing = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
if ($existing) {
    # 幂等：存在就刷新（含把误加的 LocalSubnet 收回来的情况）
    Set-NetFirewallRule -DisplayName $name -Enabled True -Profile Any -Action Allow -RemoteAddress $remote -Direction Inbound
    Write-Host "[=] $name 已存在，已刷新为：只允许 Tailscale 100.64.0.0/10" -ForegroundColor Yellow
} else {
    New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort 3099 `
        -Action Allow -Profile Any -RemoteAddress $remote | Out-Null
    Write-Host "[+] 已创建 $name（TCP 3099 / 入站 / 只允许 100.64.0.0/10）" -ForegroundColor Green
}

# —— 自检 ——
Write-Host ""
Write-Host "== 自检 1：规则本身 ==" -ForegroundColor Cyan
$r = Get-NetFirewallRule -DisplayName $name
$af = $r | Get-NetFirewallAddressFilter
$pf = $r | Get-NetFirewallPortFilter
Write-Host ("  enabled={0}  action={1}  profile={2}  port={3}  remote=[{4}]" -f `
    $r.Enabled, $r.Action, $r.Profile, $pf.LocalPort, ($af.RemoteAddress -join ', '))
if (($af.RemoteAddress -join ',') -match 'LocalSubnet') {
    Write-Host "  [!] 规则里出现了 LocalSubnet —— 那等于把 cyx 的登录码放到局域网上，请立刻去掉。" -ForegroundColor Red
}

Write-Host ""
Write-Host "== 自检 2：扫码页是不是真的在听 Tailscale 那张网卡 ==" -ForegroundColor Cyan
# 注意：扫码页**只在需要人扫码时才开**（qr-serve.js 文件头写明"不常驻"）。
#   现在没看到监听是**正常的** —— 它会在被判「被顶号作废」或「卡死兜底」时才起来。
$tsip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
         Where-Object { $_.IPAddress -match '^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.' } |
         Select-Object -First 1).IPAddress
if (-not $tsip) {
    Write-Host "  [!] 本机没有 Tailscale 地址 —— Tailscale 没登录？没起？" -ForegroundColor Red
} else {
    Write-Host "  Tailscale 地址: $tsip  ⇒ 手机上要打开的是 http://${tsip}:3099"
    $listen = netstat -ano | Select-String ":3099 .*LISTENING"
    if ($listen) { $listen | ForEach-Object { Write-Host "  $_" } }
    else { Write-Host "  （现在没有进程在听 3099 —— 正常，扫码页不常驻）" -ForegroundColor DarkGray }
}

Write-Host ""
Write-Host "== 还差一步：只能从手机验证 ==" -ForegroundColor Cyan
Write-Host "  防火墙规则**没法在本机自测**：本机连自己的 Tailscale 地址走的是回环路径，"
Write-Host "  根本不经过入站过滤 ⇒ 本机 curl 通不能证明手机上通（那是假绿）。"
Write-Host "  真正的验收是：下次 cyx 掉线、扫码页起来时，手机上打开上面那个 http:// 地址。"
Write-Host "  打不开就先查两件事：① 手机上的 Tailscale 开着吗 ② tailscale status 里手机是不是 online。"
Write-Host ""
Write-Host "完成。" -ForegroundColor Green
