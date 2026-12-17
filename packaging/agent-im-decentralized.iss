; Agent IM decentralized node installer (Inno Setup 6)
; Per-user install (no admin rights required); data stays under {app}\app\data and is never removed.
;
; Build package first:
;   node scripts/package-decentralized.mjs --out dist/decentralized-node
; Compile:
;   packaging\ISCC.exe /DServerDir=dist\decentralized-node /DMyAppVersion=0.1.0 /DMyAppVersionNumeric=0.1.0.0 /Odist packaging\agent-im-decentralized.iss

#ifndef ServerDir
  #define ServerDir "..\dist\decentralized-node"
#endif
#ifndef MyAppVersion
  #define MyAppVersion "0.1.0"
#endif
#ifndef MyAppVersionNumeric
  #define MyAppVersionNumeric "0.1.0.0"
#endif

#define MyAppName "Agent IM Decentralized"
#define MyAppPublisher "Agent IM"

[Setup]
AppId={{C5F2D7A1-6B44-4D8E-9E21-7A9D3F1B2C64}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\AgentIMDecentralized
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
DisableDirPage=auto
UsePreviousAppDir=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=agent-im-decentralized-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
UninstallDisplayIcon={app}\start.cmd
UninstallDisplayName={#MyAppName} {#MyAppVersion}
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} installer
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}
VersionInfoVersion={#MyAppVersionNumeric}

[Files]
Source: "{#ServerDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Dirs]
Name: "{app}\app\data"; Flags: uninsneveruninstall

[Icons]
Name: "{autoprograms}\Agent IM Decentralized"; Filename: "{app}\start-no-browser.cmd"; WorkingDir: "{app}"
Name: "{autodesktop}\Agent IM Decentralized"; Filename: "{app}\start-no-browser.cmd"; WorkingDir: "{app}"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create desktop shortcut"; GroupDescription: "Shortcuts:"

[Run]
Filename: "{app}\README.txt"; Description: "View usage notes"; Flags: postinstall shellexec nowait skipifsilent

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if not FileExists(ExpandConstant('{app}\app\decentralized-node.mjs')) then
      SuppressibleMsgBox('Install seems incomplete: missing app\decentralized-node.mjs', mbError, MB_OK, IDOK);
    if not FileExists(ExpandConstant('{app}\runtime\node.exe')) then
      SuppressibleMsgBox('Install seems incomplete: missing runtime\node.exe', mbError, MB_OK, IDOK);
    if not DirExists(ExpandConstant('{app}\app\data')) then
      ForceDirectories(ExpandConstant('{app}\app\data'));
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{app}\app\data');
    if DirExists(DataDir) then
      SuppressibleMsgBox('Agent IM data was kept (identity keys, org ledger, rooms, tasks):' + #13#10 + DataDir,
        mbInformation, MB_OK, IDOK);
  end;
end;
