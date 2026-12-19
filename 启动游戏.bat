@echo off
chcp 65001 >nul
title 笨蛋杀手 - 游戏服务器
cd /d "%~dp0"
set PORT=3456

where node >nul 2>nul
if %errorlevel%==0 goto run
if exist "%ProgramFiles%\nodejs\node.exe" (set NODE="%ProgramFiles%\nodejs\node.exe" & goto run)
if exist "%ProgramFiles(x86)%\nodejs\node.exe" (set NODE="%ProgramFiles(x86)%\nodejs\node.exe" & goto run)
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" (set NODE="%LOCALAPPDATA%\Programs\nodejs\node.exe" & goto run)
if exist "C:\Program Files\DSH Desktop\DSH Desktop.exe" (set NODE="C:\Program Files\DSH Desktop\DSH Desktop.exe" & set ELECTRON_RUN_AS_NODE=1 & goto run)

echo.
echo  [错误] 未找到 Node.js。
echo  请到 https://nodejs.org 下载安装 LTS 版本，安装完成后重新双击本脚本。
echo  或者让 DeepSeek 助手帮你安装（winget install OpenJS.NodeJS.LTS）。
echo.
pause
exit /b 1

:run
if defined NODE (%NODE% server.js) else (node server.js)
echo.
echo  服务器已停止。5 秒后自动重启（按 Ctrl+C 或直接关闭窗口可退出）。
timeout /t 5 /nobreak >nul
goto run
