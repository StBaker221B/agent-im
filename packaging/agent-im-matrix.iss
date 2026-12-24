; Agent IM Matrix (Tuwunel) installer (Inno Setup 6)
;
; Bundle: Node runtime + Agent IM Matrix server bundle + web/dist + minimal WSL2
; rootfs containing Tuwunel. The launcher imports a private WSL distro named
; AgentIM-Tuwunel on first run; no existing distro/Docker is touched.

#ifndef ServerDir
  #define ServerDir "..\dist\matrix-node"
#endif
#ifndef MyAppVersion
  #define MyAppVersion "0.1.0"
#endif
#ifndef MyAppVersionNumeric
  #define MyAppVersionNumeric "0.1.0.0"
#endif

#define MyAppName "Agent IM Matrix"
#define MyAppPublisher "Agent IM"
#define TuwunelDistro "AgentIM-Tuwunel"

[Setup]
AppId={{9C6E3A7D-2E4F-4B7A-9C51-5D2B8F1A6C44}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={src}\Agent IM
DefaultGroupName=Agent IM Matrix
DisableProgramGroupPage=yes
DisableDirPage=auto
UsePreviousAppDir=yes
UsePreviousGroup=yes
OutputDir=..\dist
OutputBaseFilename=agent-im-matrix-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
PrivilegesRequired=lowest
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\start.cmd
UninstallDisplayName={#MyAppName} {#MyAppVersion}
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} matrix + bundled Tuwunel installer
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}
VersionInfoVersion={#MyAppVersionNumeric}

[Files]
Source: "{#ServerDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Dirs]
; User data stays on uninstall; Matrix DB lives inside the WSL distro (removed
; by unregistering the private distro).
Name: "{app}\app\data"; Flags: uninsneveruninstall

[Icons]
Name: "{autoprograms}\Agent IM Matrix"; Filename: "{sys}\wscript.exe"; Parameters: "//nologo ""{app}\start-hidden.vbs"""; WorkingDir: "{app}"
Name: "{autodesktop}\Agent IM Matrix"; Filename: "{sys}\wscript.exe"; Parameters: "//nologo ""{app}\start-hidden.vbs"""; WorkingDir: "{app}"; Tasks: desktopicon
Name: "{autoprograms}\Agent IM Matrix (Stop)"; Filename: "{app}\stop.cmd"; WorkingDir: "{app}"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts:"

[Run]
Filename: "{sys}\wscript.exe"; Parameters: "//nologo ""{app}\start-hidden.vbs"""; Description: "Launch Agent IM Matrix"; Flags: postinstall nowait skipifsilent shellexec

; Data preservation: installer upgrades/uninstalls must NOT unregister or delete the
; private Tuwunel WSL distro (Matrix DB lives there) or app\data. Use purge.cmd
; explicitly when a full data wipe is intended.
[UninstallRun]
Filename: "{sys}\wsl.exe"; Parameters: "--terminate {#TuwunelDistro}"; Flags: runhidden; RunOnceId: "stop-tuwunel"
