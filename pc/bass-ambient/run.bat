@echo off
rem Bass Ambient for the PC: the first run installs what it needs (Python 3 from python.org).
cd /d "%~dp0"
py -3 -c "import numpy, soundcard" 2>nul || py -3 -m pip install --user -r requirements.txt
py -3 bass_ambient_pc.py %*
if errorlevel 1 pause
