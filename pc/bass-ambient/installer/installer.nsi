; Bass Ambient for the PC: the Windows installer (NSIS 3). Built by ../build-installer.sh.
; For the user who runs it (no administrator): %LOCALAPPDATA%\Programs\Bass Ambient, Start menu and desktop
; shortcuts, an uninstaller in Settings > Apps.
Unicode true
!include "MUI2.nsh"

!ifndef VERSION
  !define VERSION "1.0.1"
!endif
!define NAME "Bass Ambient"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\BassAmbientPC"

Name "${NAME}"
OutFile "BassAmbientSetup-${VERSION}.exe"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
InstallDirRegKey HKCU "Software\BassAmbientPC" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "FileDescription" "${NAME} installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "MIT"

!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_WELCOMEPAGE_TEXT "Your extra monitors will glow with the bass of whatever this PC plays, the way the car's ambient lights do in Bass Ambient.$\r$\n$\r$\nThe main monitor is left alone: it shows a small control window.$\r$\n$\r$\nNothing else is needed: Python comes with it."
!define MUI_FINISHPAGE_RUN "$INSTDIR\BassAmbient.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Start ${NAME} now"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "Install"
  ; a running copy holds its files: closed first
  nsExec::Exec 'taskkill /f /im BassAmbient.exe'
  SetOutPath "$INSTDIR"
  RMDir /r "$INSTDIR\_internal"
  File /r "app\*.*"
  File "icon.ico"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\BassAmbient.exe" "" "$INSTDIR\icon.ico"
  CreateShortcut "$SMPROGRAMS\${NAME} (demo beat).lnk" "$INSTDIR\BassAmbient.exe" "--demo" "$INSTDIR\icon.ico"
  CreateShortcut "$DESKTOP\${NAME}.lnk" "$INSTDIR\BassAmbient.exe" "" "$INSTDIR\icon.ico"
  WriteRegStr HKCU "Software\BassAmbientPC" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "Publisher" "HodgCodg"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\icon.ico"
  WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /f /im BassAmbient.exe'
  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$SMPROGRAMS\${NAME} (demo beat).lnk"
  Delete "$DESKTOP\${NAME}.lnk"
  RMDir /r "$INSTDIR\_internal"
  Delete "$INSTDIR\BassAmbient.exe"
  Delete "$INSTDIR\icon.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNKEY}"
  DeleteRegKey HKCU "Software\BassAmbientPC"
SectionEnd
