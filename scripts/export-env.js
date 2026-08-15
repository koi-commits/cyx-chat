// 从 ~/.claude/settings.json 的 env 块读取一个键，输出到 stdout（供 start.bat 注入 cc-connect 环境）。
// 用法: node export-env.js ANTHROPIC_BASE_URL  → 打印该键的值（无换行）
// 背景：cc-connect 进程内部 sdk/标题生成查询读环境变量，settings.json 只管 claude.exe，故 start.bat 需显式注入。
const key = process.argv[2];
const s = require(process.env.USERPROFILE + '/.claude/settings.json');
process.stdout.write(String((s.env && s.env[key]) || ''));
