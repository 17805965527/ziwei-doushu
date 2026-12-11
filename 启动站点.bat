@echo off
chcp 65001 >nul
cd /d E:\ziwei-doushu

echo ========================================
echo  紫微斗数站点启动器
echo ========================================
echo.

netstat -ano | findstr ":3000" | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo 检测到 3000 端口已被占用，站点很可能已经在运行。
  echo 正在为你打开浏览器，地址: http://localhost:3000
  start "" "http://localhost:3000"
  echo 若想重启，请先结束占用 3000 端口的 node 进程。
  echo.
  pause
  exit /b 0
)

echo 正在启动紫微斗数站点...
echo 启动后请打开浏览器访问: http://localhost:3000
echo 关闭此窗口即停止服务。
echo.

npm run start
set EXITCODE=%errorlevel%
echo.
if not "%EXITCODE%"=="0" (
  echo 站点启动失败，退出码 %EXITCODE%，请查看上方错误信息。
) else (
  echo 站点已停止。
)
pause
exit /b %EXITCODE%
