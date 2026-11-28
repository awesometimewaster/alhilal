@echo off
title Live Demo All-in-One - LKP Al Hilal Bandung
cd /d "%~dp0"
echo Menjalankan Live Demo All-in-One LKP Al Hilal Bandung di http://localhost:3000 ...
start "" "http://localhost:3000"
node server.js
pause
