@echo off
chcp 65001 >nul
set HTTP_PORT=8787
set UDP_PORT=8788
set HOST=::
echo 启动重装机兵3联机服务器 (HTTP:%HTTP_PORT% UDP:%UDP_PORT% HOST:%HOST%)...
node src\index.js
pause
