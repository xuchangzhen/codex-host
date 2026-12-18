use super::*;

#[cfg(unix)]
fn executable(path: &std::path::Path, source: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, source).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
}

#[cfg(unix)]
#[test]
fn missing_tools_report_specific_failures_before_installation_or_service_changes() {
    let root = std::env::temp_dir().join(format!("codexhost-ssh-missing-{}", std::process::id()));
    for (action, missing, expected) in [
        ("install", "node", 45),
        ("install", "codex", 57),
        ("install", "curl", 56),
        ("restart", "node", 45),
        ("restart", "codexhost", 58),
        ("repair", "node", 45),
        ("repair", "codexhost", 58),
        ("update", "node", 45),
    ] {
        let home = root.join(format!("{action}-{missing}"));
        let bin = home.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        if action != "install" {
            std::fs::create_dir_all(home.join(".codexhost/remote")).unwrap();
            std::fs::write(home.join(".codexhost/remote/manifest.json"), "{}").unwrap();
        }
        // Restrict PATH to this fixture: a tool installed on the test host must not mask
        // a missing remote prerequisite. Only filesystem/OS helpers are real executables.
        for tool in ["mkdir", "rmdir", "uname"] {
            let source = ["/bin", "/usr/bin"]
                .iter()
                .map(|directory| std::path::Path::new(directory).join(tool))
                .find(|file| file.is_file())
                .unwrap();
            std::os::unix::fs::symlink(source, bin.join(tool)).unwrap();
        }
        for tool in ["node", "npm", "codex", "codexhost", "curl"] {
            if tool != missing {
                let source = if tool == "node" {
                    "#!/bin/sh\nexit 0\n"
                } else {
                    "#!/bin/sh\nprintf '%s\\n' called >> \"$HOME/calls\"\nexit 0\n"
                };
                executable(&bin.join(tool), source);
            }
        }
        let mut r = request();
        r.action = action.into();
        r.version = Some("1.2.3".into());
        let result = Command::new("/bin/sh")
            .args(["-c", &script(&r).unwrap()])
            .env_clear()
            .env("HOME", &home)
            .env("PATH", &bin)
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(expected), "{action}: {missing}");
        assert!(!home.join("calls").exists(), "{action}: {missing}");
        assert!(!home.join(".codexhost/ssh-setup.lock").exists());
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn login_environment_finds_tools_despite_a_system_node_and_noisy_startup() {
    let root = std::env::temp_dir().join(format!("codexhost-ssh-login-{}", std::process::id()));
    let system = root.join("system");
    let selected = root.join("selected node's bin");
    std::fs::create_dir_all(&system).unwrap();
    std::fs::create_dir_all(&selected).unwrap();
    executable(&system.join("node"), "#!/bin/sh\nexit 1\n");
    executable(
        &selected.join("node"),
        "#!/bin/sh\ncase \"$*\" in *process.platform*) echo linux-x64;; esac\n",
    );
    for tool in ["npm", "codex", "codexhost"] {
        executable(&selected.join(tool), "#!/bin/sh\nexit 0\n");
    }
    // A shell fixture loads a version manager only when both login and interactive flags
    // are present. Its output exceeds a pipe buffer and contains non-UTF8 bytes.
    let shell = root.join("user shell");
    executable(
        &shell,
        r#"#!/bin/sh
[ "$1" = -l ] && [ "$2" = -i ] && [ "$3" = -c ] || exit 99
head -c 100000 /dev/zero
printf '\377welcome\n'
PATH="$SELECTED_BIN:$PATH"; export PATH
exec /bin/sh -c "$4"
"#,
    );
    std::fs::create_dir_all(root.join(".codexhost/remote")).unwrap();
    std::fs::write(root.join(".codexhost/remote/manifest.json"), "{}").unwrap();
    let mut r = request();
    r.action = "restart".into();
    let run = |recorded: &std::path::Path| {
        Command::new("/bin/sh")
            .args(["-c", &remote_command(&r, &script(&r).unwrap())])
            .env_clear()
            .env("HOME", &root)
            .env("SHELL", &shell)
            .env("PATH", format!("{}:/usr/bin:/bin", system.display()))
            .env("SELECTED_BIN", &selected)
            .env("CODEXHOST_HOST_NODE_PATH", recorded)
            .output()
            .unwrap()
    };
    let result = run(&root.join("removed-node"));
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let tail = read_output_tail(result.stdout.as_slice()).unwrap();
    assert_eq!(tail.len(), 16_384);
    assert_eq!(response_state(&tail).unwrap(), "installed");
    // A still-executable recorded runtime wins over the shell default. Unsupported versions
    // stop before mutating the service.
    assert_eq!(run(&system.join("node")).status.code(), Some(55));
    std::fs::remove_file(selected.join("codexhost")).unwrap();
    assert_eq!(run(&root.join("removed-node")).status.code(), Some(58));
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn inspect_does_not_require_a_shell_or_node_and_requires_a_state_marker() {
    let root = std::env::temp_dir().join(format!("codexhost-ssh-inspect-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let r = request();
    let run = || {
        Command::new("/bin/sh")
            .args(["-c", &remote_command(&r, &script(&r).unwrap())])
            .env_clear()
            .env("HOME", &root)
            .env("SHELL", "/missing-shell")
            .output()
            .unwrap()
    };
    assert_eq!(response_state(&run().stdout).unwrap(), "not-installed");
    std::fs::create_dir_all(root.join(".codexhost/remote")).unwrap();
    std::fs::write(root.join(".codexhost/remote/manifest.json"), "{}").unwrap();
    assert_eq!(response_state(&run().stdout).unwrap(), "installed");
    for invalid in ["installed", "welcome", "__CODEXHOST_SSH_STATE__=unexpected"] {
        assert!(response_state(invalid.as_bytes()).is_err());
    }
    std::fs::remove_dir_all(root).unwrap();
}
fn request() -> Request {
    Request {
        hostname: "user@host".into(),
        port: Some(2222),
        identity: Some("/tmp/key with spaces".into()),
        action: "inspect".into(),
        version: None,
        uninstall_package: false,
    }
}

#[cfg(unix)]
struct RestartFixture {
    root: std::path::PathBuf,
    home: std::path::PathBuf,
    bin: std::path::PathBuf,
    shell: std::path::PathBuf,
}

#[cfg(unix)]
impl RestartFixture {
    fn new(manifest: bool, codexhost: bool) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "codexhost-ssh-restart-{}-{unique}",
            std::process::id()
        ));
        let home = root.join("home");
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for tool in ["mkdir", "rmdir", "find", "tail", "tr", "cut"] {
            let source = ["/bin", "/usr/bin"]
                .iter()
                .map(|directory| std::path::Path::new(directory).join(tool))
                .find(|file| file.is_file())
                .unwrap();
            std::os::unix::fs::symlink(source, bin.join(tool)).unwrap();
        }
        if manifest {
            let path = home.join(".codexhost/remote/manifest.json");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "{}").unwrap();
        }
        executable(&bin.join("node"), "#!/bin/sh\nexit 0\n");
        for tool in ["npm", "codex"] {
            executable(
                &bin.join(tool),
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$HOME/calls\"\n",
            );
        }
        if codexhost {
            executable(
                &bin.join("codexhost"),
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$HOME/calls\"\nif [ \"$RESTART_FAIL\" = 1 ]; then printf '%s\\n' 'shell banner' 'codexhost remote: Shared Host belongs to another install' >&2; exit 1; fi\nprintf '%s\\n' '{\"state\":\"running\"}'\n",
            );
        }
        let shell = root.join("version-manager login shell");
        executable(
            &shell,
            r#"#!/bin/sh
[ "$1" = "-l" ] && [ "$2" = "-i" ] && [ "$3" = "-c" ] || exit 99
printf 'fresh login shell\n' >> "$HOME/login"
PATH="$FIXTURE_BIN"; export PATH
exec /bin/sh -c "$4"
"#,
        );
        Self {
            root,
            home,
            bin,
            shell,
        }
    }

    fn run(&self, request: &Request, fail_restart: bool) -> std::process::Output {
        let script = script(request).unwrap();
        Command::new("/bin/sh")
            .args(["-c", &remote_command(request, &script)])
            .env_clear()
            .env("HOME", &self.home)
            .env("SHELL", &self.shell)
            .env("FIXTURE_BIN", &self.bin)
            .env("RESTART_FAIL", if fail_restart { "1" } else { "0" })
            .output()
            .unwrap()
    }

    fn remove(self) {
        std::fs::remove_dir_all(self.root).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn restart_uses_the_login_shell_and_only_runs_the_fixed_remote_action() {
    let fixture = RestartFixture::new(true, true);
    let mut r = request();
    r.action = "restart".into();

    let result = fixture.run(&r, false);

    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(response_state(&result.stdout).unwrap(), "installed");
    assert_eq!(
        std::fs::read_to_string(fixture.home.join("login")).unwrap(),
        "fresh login shell\n"
    );
    assert_eq!(
        std::fs::read_to_string(fixture.home.join("calls")).unwrap(),
        "remote restart\n"
    );
    assert!(!fixture.home.join(".codexhost/ssh-setup.lock").exists());
    fixture.remove();
}

#[cfg(unix)]
#[test]
fn restart_requires_the_remote_install_and_respects_the_shared_setup_lock() {
    let mut r = request();
    r.action = "restart".into();

    let missing_manifest = RestartFixture::new(false, true);
    let result = missing_manifest.run(&r, false);
    assert_eq!(result.status.code(), Some(52));
    assert!(!missing_manifest.home.join("calls").exists());
    assert!(
        !missing_manifest
            .home
            .join(".codexhost/ssh-setup.lock")
            .exists()
    );
    missing_manifest.remove();

    let missing_cli = RestartFixture::new(true, false);
    let result = missing_cli.run(&r, false);
    assert_eq!(result.status.code(), Some(58));
    assert!(!missing_cli.home.join("calls").exists());
    missing_cli.remove();

    let busy = RestartFixture::new(true, true);
    let lock = busy.home.join(".codexhost/ssh-setup.lock");
    std::fs::create_dir_all(&lock).unwrap();
    let result = busy.run(&r, false);
    assert_eq!(result.status.code(), Some(49));
    assert!(!busy.home.join("calls").exists());
    assert!(lock.exists());
    busy.remove();
}

#[cfg(unix)]
#[test]
fn restart_preserves_bounded_remote_cli_failure_context_and_releases_the_lock() {
    let fixture = RestartFixture::new(true, true);
    let mut r = request();
    r.action = "restart".into();

    let result = fixture.run(&r, true);

    assert_eq!(result.status.code(), Some(64));
    let output = String::from_utf8_lossy(&result.stdout);
    assert!(output.contains("__CODEXHOST_SSH_RESTART_ERROR__="));
    assert!(output.contains("codexhost remote: Shared Host belongs to another install"));
    assert_eq!(
        super::restart_failure_message(&result.stdout),
        "Remote service restart failed: codexhost remote: Shared Host belongs to another install"
    );
    assert_eq!(
        std::fs::read_to_string(fixture.home.join("calls")).unwrap(),
        "remote restart\n"
    );
    assert!(!fixture.home.join(".codexhost/ssh-setup.lock").exists());
    fixture.remove();
}

#[test]
fn restart_failure_message_removes_controls_and_bounds_cli_detail() {
    let output = format!(
        "{}ignored\n{}bad\u{1b}{}",
        "noise",
        super::RESTART_ERROR_MARKER,
        "x".repeat(super::MAX_RESTART_ERROR_CHARS + 100)
    );
    let message = super::restart_failure_message(output.as_bytes());
    assert!(!message.chars().any(char::is_control));
    assert_eq!(
        message.chars().count(),
        "Remote service restart failed: ".chars().count() + super::MAX_RESTART_ERROR_CHARS
    );
}

#[cfg(unix)]
#[test]
fn repair_preserves_desktop_selection_before_uninstalling_and_keeps_legacy_arguments() {
    let root = std::env::temp_dir().join(format!("ssh-repair-session-{}", std::process::id()));
    let mocks = r#"
codexhost(){
  printf '%s\n' "$*" >> "$HOME/calls"
  if [ "$2" = uninstall ]; then rm -f "$HOME/.codexhost/remote/manifest.json"; fi
  return 0
}
"#;
    for (name, session, expected_install, code) in [
        ("legacy", None, "remote install", 0),
        ("ssh", Some("ssh"), "remote install", 0),
        (
            "desktop",
            Some("desktop"),
            "remote install --session desktop",
            0,
        ),
        ("invalid", Some("invalid"), "", 47),
    ] {
        let home = root.join(name);
        let manifest = home.join(".codexhost/remote/manifest.json");
        std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        std::fs::write(
            &manifest,
            serde_json::to_vec(
                &serde_json::json!({ "executionSession": session.unwrap_or("ssh") }),
            )
            .unwrap(),
        )
        .unwrap();
        if session.is_none() {
            std::fs::write(&manifest, "{}").unwrap();
        }
        let mut request = request();
        request.action = "repair".into();
        let result = Command::new("/bin/sh")
            .args(["-c", &format!("{mocks}{}", script(&request).unwrap())])
            .env_clear()
            .env("HOME", &home)
            .env("PATH", std::env::var_os("PATH").unwrap())
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(code),
            "{name}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        if code == 0 {
            assert_eq!(
                std::fs::read_to_string(home.join("calls")).unwrap(),
                format!(
                    "remote stop\nremote uninstall\n{expected_install}\nremote stop\nremote start\n"
                )
            );
            assert!(!manifest.exists());
        } else {
            assert!(!home.join("calls").exists());
            assert!(manifest.exists());
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn repair_preserves_shared_host_options_without_the_profile_environment() {
    let root = std::env::temp_dir().join(format!("ssh-repair-shared-{}", std::process::id()));
    let mocks = r#"
codexhost(){
  printf '%s\n' "$*" >> "$HOME/calls"
  if [ "$2" = install ]; then printf '%s\n' "$#" >> "$HOME/argc"; fi
  if [ "$2" = uninstall ]; then rm -f "$HOME/.codexhost/remote/manifest.json"; fi
  return 0
}
"#;
    for (name, manifest_value, expected_install, expected_argc, code) in [
        (
            "default",
            serde_json::json!({ "sharedDataDirectory": "/home/user/.codexhost" }),
            "remote install --shared-data /home/user/.codexhost",
            "4",
            0,
        ),
        (
            "custom-with-space",
            serde_json::json!({ "sharedDataDirectory": "/srv/codex host/shared" }),
            "remote install --shared-data /srv/codex host/shared",
            "4",
            0,
        ),
        (
            "desktop",
            serde_json::json!({
                "executionSession": "desktop",
                "sharedDataDirectory": "/srv/shared",
            }),
            "remote install --session desktop --shared-data /srv/shared",
            "6",
            0,
        ),
        (
            "shared-native",
            serde_json::json!({ "nativeHost": "shared" }),
            "remote install --native-host shared",
            "4",
            0,
        ),
        (
            "shared-native-custom-directory",
            serde_json::json!({
                "executionSession": "desktop",
                "sharedDataDirectory": "/srv/shared host",
                "nativeHost": "shared",
            }),
            "remote install --session desktop --shared-data /srv/shared host --native-host shared",
            "8",
            0,
        ),
        (
            "invalid-native",
            serde_json::json!({ "nativeHost": "unknown" }),
            "",
            "",
            47,
        ),
        (
            "relative",
            serde_json::json!({ "sharedDataDirectory": "relative/shared" }),
            "",
            "",
            47,
        ),
        (
            "not-a-string",
            serde_json::json!({ "sharedDataDirectory": 7 }),
            "",
            "",
            47,
        ),
        (
            // Both opt-ins come from one read, so a valid session does not
            // survive a malformed shared directory in the same manifest.
            "session-with-invalid-shared",
            serde_json::json!({
                "executionSession": "desktop",
                "sharedDataDirectory": "relative/shared",
            }),
            "",
            "",
            47,
        ),
    ] {
        let home = root.join(name);
        let manifest = home.join(".codexhost/remote/manifest.json");
        std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        std::fs::write(&manifest, serde_json::to_vec(&manifest_value).unwrap()).unwrap();
        let mut request = request();
        request.action = "repair".into();
        // The damaged profile no longer exports CODEXHOST_SHARED_DATA_DIR.
        let result = Command::new("/bin/sh")
            .args(["-c", &format!("{mocks}{}", script(&request).unwrap())])
            .env_clear()
            .env("HOME", &home)
            .env("PATH", std::env::var_os("PATH").unwrap())
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(code),
            "{name}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        if code == 0 {
            assert_eq!(
                std::fs::read_to_string(home.join("calls")).unwrap(),
                format!(
                    "remote stop\nremote uninstall\n{expected_install}\nremote stop\nremote start\n"
                ),
                "{name}"
            );
            // The directory is passed as one argument even when it contains spaces.
            assert_eq!(
                std::fs::read_to_string(home.join("argc")).unwrap(),
                format!("{expected_argc}\n"),
                "{name}"
            );
        } else {
            assert!(!home.join("calls").exists(), "{name}");
            assert!(manifest.exists(), "{name}");
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn uninstall_stops_before_removing_setup_and_only_removes_an_explicit_matching_package() {
    let root = std::env::temp_dir().join(format!("codexhost-ssh-uninstall-{}", std::process::id()));
    let mocks = r#"
node(){ case "$2" in *realpathSync*) return "${MATCH_CODE:-0}";; *) return 0;; esac; }
npm(){
  case "$1" in
    root) printf '%s\n' "$HOME/npm";;
    uninstall) printf '%s\n' 'npm uninstall' >> "$HOME/calls"; [ "${FAIL:-}" != npm ] || return 1; rm "$HOME/npm/@codexhost/cli/package.json";;
    *) return 99;;
  esac
}
codexhost(){
  printf '%s\n' "$*" >> "$HOME/calls"
  case "$2" in
    stop) [ "${FAIL:-}" != stop ];;
    status) printf '%s\n' '{"protocol": "codexhost"}';;
    uninstall) [ "${FAIL:-}" != uninstall ] || return 1; rm -f "$HOME/.codexhost/remote/manifest.json";;
    *) return 99;;
  esac
}
"#;
    for (name, remove_package, failure, match_code, code, expected_calls) in [
        (
            "service",
            false,
            "",
            "0",
            0,
            "remote stop\nremote uninstall\n",
        ),
        (
            "package",
            true,
            "",
            "0",
            0,
            "remote stop\nremote uninstall\nnpm uninstall\n",
        ),
        ("mismatch", true, "", "1", 59, ""),
        (
            "stop-failure",
            true,
            "stop",
            "0",
            50,
            "remote stop\nremote status\n",
        ),
        (
            "uninstall-failure",
            true,
            "uninstall",
            "0",
            51,
            "remote stop\nremote uninstall\n",
        ),
        (
            "npm-failure",
            true,
            "npm",
            "0",
            60,
            "remote stop\nremote uninstall\nnpm uninstall\n",
        ),
    ] {
        let home = root.join(name);
        let remote = home.join(".codexhost/remote");
        let package = home.join("npm/@codexhost/cli");
        std::fs::create_dir_all(remote.join("data")).unwrap();
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(remote.join("manifest.json"), "{}").unwrap();
        std::fs::write(remote.join("data/chat"), "keep").unwrap();
        std::fs::write(package.join("package.json"), "{}").unwrap();
        let mut r = request();
        r.action = "uninstall".into();
        r.uninstall_package = remove_package;
        let result = Command::new("/bin/sh")
            .args(["-c", &format!("{mocks}{}", script(&r).unwrap())])
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &home)
            .env("FAIL", failure)
            .env("MATCH_CODE", match_code)
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(code),
            "{name}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(
            std::fs::read_to_string(home.join("calls")).unwrap_or_default(),
            expected_calls,
            "{name}"
        );
        assert_eq!(
            package.join("package.json").exists(),
            !(remove_package && code == 0),
            "{name}"
        );
        assert_eq!(
            remote.join("manifest.json").exists(),
            code != 0 && code != 60,
            "{name}"
        );
        assert_eq!(
            std::fs::read_to_string(remote.join("data/chat")).unwrap(),
            "keep"
        );
        assert!(!home.join(".codexhost/ssh-setup.lock").exists());
        if code == 0 {
            assert_eq!(response_state(&result.stdout).unwrap(), "not-installed");
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn passes_identity_and_destination_as_separate_arguments() {
    let r = request();
    let args = arguments(&r, &script(&r).unwrap());
    assert!(args.windows(2).any(|a| a == ["-i", "/tmp/key with spaces"]));
    assert!(args.windows(2).any(|a| a == ["--", "user@host"]));
}
#[test]
fn refuses_options_and_unpublished_versions() {
    let mut r = request();
    r.hostname = "-oProxyCommand=x".into();
    assert!(script(&r).is_err());
    r.hostname = "host".into();
    r.action = "install".into();
    r.version = Some("1.2.3;echo bad".into());
    assert!(script(&r).is_err());
    r.version = Some("1.2.3-dev".into());
    assert!(script(&r).is_err());
    r.action = "update".into();
    assert!(script(&r).is_err());
    r.version = None;
    assert!(script(&r).is_err());
}
#[cfg(unix)]
#[test]
fn maintenance_finds_tools_beside_the_recorded_node() {
    let root = std::env::temp_dir().join(format!("codexhost-ssh-node-{}", std::process::id()));
    let bin = root.join("node/bin");
    let system = root.join("system");
    std::fs::create_dir_all(&system).unwrap();
    executable(&system.join("node"), "#!/bin/sh\nexit 1\n");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(root.join(".codexhost/remote")).unwrap();
    std::fs::write(root.join(".codexhost/remote/manifest.json"), "{}").unwrap();
    executable(
        &bin.join("node"),
        "#!/bin/sh\ncase \"$*\" in *process.platform*) echo linux-x64;; esac\n",
    );
    for tool in ["npm", "codexhost"] {
        executable(&bin.join(tool), "#!/bin/sh\nexit 0\n");
    }
    let mut r = request();
    r.version = None;
    for action in ["restart", "repair"] {
        r.action = action.into();
        let run = |node: Option<&std::path::Path>| {
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", &script(&r).unwrap()])
                .env_clear()
                .env("HOME", &root)
                .env("PATH", format!("{}:/usr/bin:/bin", system.display()));
            if let Some(node) = node {
                command.env("CODEXHOST_HOST_NODE_PATH", node);
            }
            command.output().unwrap()
        };
        assert_eq!(run(None).status.code(), Some(55), "{action}");
        assert!(run(Some(&bin.join("node"))).status.success(), "{action}");
    }
    std::fs::remove_dir_all(root).unwrap();
}
#[cfg(unix)]
#[test]
fn takes_over_a_lock_left_by_an_interrupted_run() {
    let root = std::env::temp_dir().join(format!("codexhost-ssh-lock-{}", std::process::id()));
    let lock = root.join(".codexhost/ssh-setup.lock");
    std::fs::create_dir_all(&lock).unwrap();
    let mut r = request();
    r.action = "repair".into();
    let mocks = "node(){ :; }; codexhost(){ :; }; ";
    let run = || {
        Command::new("/bin/sh")
            .args(["-c", &format!("{mocks}{}", script(&r).unwrap())])
            .env("HOME", &root)
            .output()
            .unwrap()
    };
    // A lock that could belong to a run still in progress is respected.
    assert_eq!(run().status.code(), Some(49));
    assert!(lock.exists());
    let stale = std::time::SystemTime::now() - Duration::from_secs(20 * 60);
    std::fs::File::open(&lock)
        .unwrap()
        .set_modified(stale)
        .unwrap();
    assert!(run().status.success());
    assert!(!lock.exists());
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn install_and_update_use_self_hosted_release_source_without_upstream_npm() {
    for action in ["install", "update"] {
        let mut r = request();
        r.action = action.into();
        r.version = Some("1.2.3".into());
        let script = script(&r).unwrap();
        assert!(
            script.contains("https://github.com/xuchangzhen/codex-host/releases/download/"),
            "{action}"
        );
        assert!(script.contains("release-manifest.json"), "{action}");
        assert!(script.contains("CH_VERSION='1.2.3'"), "{action}");
        assert!(script.contains("codexhost self-hosted wrapper"), "{action}");
        assert!(
            script.contains("[ -L \"$HOME/.local/bin/codexhost\" ]"),
            "{action}"
        );
        assert!(
            script.contains("mv -f \"$CH_WRAP\" \"$HOME/.local/bin/codexhost\""),
            "{action}"
        );
        assert!(script.contains("run_macos_brokers"), "{action}");
        assert!(
            script.contains("claude-code antigravity codebuddy workbuddy workbuddy-cn cursor-cli"),
            "{action}"
        );
        assert!(!script.contains("@codexhost/cli"), "{action}");
        assert!(!script.contains("npm install"), "{action}");
        if action == "update" {
            assert!(!script.contains("--native-host shared"), "{action}");
        } else {
            assert!(script.contains("--native-host shared"), "{action}");
        }
        let syntax = Command::new("/bin/sh")
            .args(["-n", "-c", &script])
            .output()
            .unwrap();
        assert!(
            syntax.status.success(),
            "{action}: sh -n failed: {}",
            String::from_utf8_lossy(&syntax.stderr)
        );
    }
}

#[cfg(unix)]
#[test]
fn repair_and_uninstall_report_missing_platform_package_separately_from_permissions() {
    let root = std::env::temp_dir().join(format!(
        "codexhost-ssh-repair-missing-pkg-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let mocks = r#"
node(){
  case "$*" in
    *manifest.json*) printf '\n' ;;
    *) return 0 ;;
  esac
}
codexhost(){
  printf '%s\n' "$*" >> "$HOME/calls"
  if [ "$MODE" = missing-pkg ]; then
    printf '%s\n' "codexhost: missing optional platform package '@codexhost/cli-linux-x64'. Reinstall @codexhost/cli without --omit=optional." >&2
    return 1
  fi
  if [ "$MODE" = perm-error ] && [ "$2" = uninstall ]; then
    printf '%s\n' "EACCES: permission denied" >&2
    return 1
  fi
  return 0
}
"#;
    for (name, action, mode, expected_code) in [
        ("repair-missing-pkg", "repair", "missing-pkg", 61),
        ("uninstall-missing-pkg", "uninstall", "missing-pkg", 61),
        ("repair-perm-error", "repair", "perm-error", 51),
    ] {
        let home = root.join(name);
        let manifest = home.join(".codexhost/remote/manifest.json");
        std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        std::fs::write(&manifest, "{}").unwrap();
        let mut r = request();
        r.action = action.into();
        let result = Command::new("/bin/sh")
            .args(["-c", &format!("{mocks}{}", script(&r).unwrap())])
            .env("HOME", &home)
            .env("MODE", mode)
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(expected_code),
            "{name}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(manifest.exists(), "{name}");
        assert!(!home.join(".codexhost/ssh-setup.lock").exists(), "{name}");
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn executes_repair_and_releases_setup_lock() {
    let root = std::env::temp_dir().join(format!(
        "codexhost-ssh-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(root.join(".codexhost/remote")).unwrap();
    std::fs::write(root.join(".codexhost/remote/manifest.json"), "{}").unwrap();
    let mut r = request();
    let mocks = r#"node(){ case "$*" in *manifest.json*) printf '\n';; *) :;; esac; }; codexhost(){ printf '%s\n' "$*" >> "$HOME/calls"; }; "#;
    r.action = "repair".into();
    r.version = None;
    let repair = format!("{mocks}{}", script(&r).unwrap());
    let repaired = Command::new("sh")
        .args(["-c", &repair])
        .env("HOME", &root)
        .output()
        .unwrap();
    assert!(repaired.status.success());
    assert_eq!(
        std::fs::read_to_string(root.join("calls")).unwrap(),
        "remote stop\nremote uninstall\nremote install\nremote stop\nremote start\n"
    );
    assert!(!root.join(".codexhost/ssh-setup.lock").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn node_version_gate_follows_the_npm_engine_range() {
    let real_node = Command::new("/bin/sh")
        .args(["-c", "command -v node"])
        .output()
        .unwrap();
    assert!(
        real_node.status.success(),
        "the gate test runs the real Node.js"
    );
    let real_node = String::from_utf8(real_node.stdout)
        .unwrap()
        .trim()
        .to_owned();
    let root = std::env::temp_dir().join(format!("codexhost-ssh-gate-{}", std::process::id()));
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for tool in ["mkdir", "rmdir", "uname", "find", "dirname"] {
        if let Some(source) = ["/bin", "/usr/bin"]
            .iter()
            .map(|directory| std::path::Path::new(directory).join(tool))
            .find(|file| file.is_file())
        {
            std::os::unix::fs::symlink(source, bin.join(tool)).unwrap();
        }
    }
    // The real Node.js evaluates the gate while reporting the version under test.
    let shim = root.join("version.cjs");
    std::fs::write(
        &shim,
        "Object.defineProperty(process, \"versions\", { value: { ...process.versions, node: process.env.GATE_NODE_VERSION } });\n",
    )
    .unwrap();
    executable(
        &bin.join("node"),
        &format!(
            "#!/bin/sh\nexec '{real_node}' --require '{}' \"$@\"\n",
            shim.display()
        ),
    );
    let mut r = request();
    r.action = "restart".into();
    let script = script(&r).unwrap();
    // Accepted versions pass the gate and stop at missing manifest (52); rejected ones exit 55.
    for (version, expected) in [
        ("22.18.9", 55),
        ("22.19.0", 52),
        ("22.22.1", 52),
        ("23.0.0", 55),
        ("23.11.1", 55),
        ("24.0.0", 52),
        ("25.1.0", 52),
        ("26.0.0", 52),
        ("20.19.0", 55),
    ] {
        let home = root.join(format!("home-{version}"));
        std::fs::create_dir_all(&home).unwrap();
        let result = Command::new("/bin/sh")
            .args(["-c", &script])
            .env_clear()
            .env("HOME", &home)
            .env("PATH", &bin)
            .env("GATE_NODE_VERSION", version)
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(expected), "Node.js {version}");
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn self_hosted_install_update_preserve_linux_symlink_and_update_host_config() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codexhost-ssh-selfhosted-{}-{unique}",
        std::process::id()
    ));
    let home = root.join("home");
    let bin = root.join("bin");
    let archive_parent = root.join("archive");
    let archive = root.join("codexhost-1.2.3-linux-x64.tar.gz");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(&archive_parent).unwrap();

    // Simulate an existing official Linux install whose CLI is a symlink into the
    // installation directory.
    let old_root = home.join(".local/share/codexhost");
    std::fs::create_dir_all(old_root.join("bin")).unwrap();
    executable(
        &old_root.join("bin/codexhost"),
        "#!/bin/sh\nprintf '%s\\n' \"new-launcher $*\" >> \"$HOME/launcher_calls\"\n",
    );
    std::fs::create_dir_all(home.join(".local/bin")).unwrap();
    let cli = home.join(".local/bin/codexhost");
    std::os::unix::fs::symlink(old_root.join("bin/codexhost"), &cli).unwrap();

    let archive_root = archive_parent.join("codexhost-1.2.3-linux-x64");
    for directory in ["bin", "app", "runtime", "libexec"] {
        std::fs::create_dir_all(archive_root.join(directory)).unwrap();
    }
    executable(
        &archive_root.join("bin/codexhost"),
        "#!/bin/sh\nprintf '%s\\n' \"new-launcher $*\" >> \"$HOME/launcher_calls\"\n",
    );
    std::fs::write(archive_root.join("app/host-runtime.mjs"), "// runtime\n").unwrap();
    executable(
        &archive_root.join("runtime/node"),
        r#"#!/bin/sh
printf '%s\n' "$*" >> "$HOME/remote_calls"
if [ "$3" = status ]; then printf '%s\n' '{"protocol":"codexhost"}'; fi
exit 0
"#,
    );
    executable(
        &archive_root.join("libexec/codexhost-shim"),
        "#!/bin/sh\nexit 0\n",
    );
    let tar = Command::new("tar")
        .args([
            "-czf",
            archive.to_str().unwrap(),
            "-C",
            archive_parent.to_str().unwrap(),
            "codexhost-1.2.3-linux-x64",
        ])
        .status()
        .unwrap();
    assert!(tar.success());

    executable(
        &bin.join("node"),
        r#"#!/bin/sh
case "$*" in
  *release-manifest.json*) printf '%s' "$FAKE_SHA" ;;
  *) exit 0 ;;
esac
"#,
    );
    executable(
        &bin.join("curl"),
        r#"#!/bin/sh
url=""; dest=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) dest="$2"; shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  *release-manifest.json)
    printf '{"assets":[{"name":"codexhost-1.2.3-linux-x64.tar.gz","sha256":"%s"}]}' "$FAKE_SHA" > "$dest"
    ;;
  *codexhost-1.2.3-linux-x64.tar.gz) cp "$FAKE_ARCHIVE" "$dest" ;;
  *) exit 22 ;;
esac
"#,
    );
    executable(
        &bin.join("sha256sum"),
        "#!/bin/sh\nprintf '%s  %s\\n' \"$FAKE_SHA\" \"$1\"\n",
    );
    executable(
        &bin.join("uname"),
        "#!/bin/sh\ncase \"$1\" in -m) echo x86_64 ;; *) echo Linux ;; esac\n",
    );
    executable(&bin.join("codex"), "#!/bin/sh\nexit 0\n");
    executable(&bin.join("codexhost"), "#!/bin/sh\nexit 0\n");

    let sha = "a".repeat(64);
    let run = |action: &str| {
        let mut r = request();
        r.action = action.into();
        r.version = Some("1.2.3".into());
        Command::new("/bin/sh")
            .args(["-c", &script(&r).unwrap()])
            .env_clear()
            .env("HOME", &home)
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("FAKE_ARCHIVE", &archive)
            .env("FAKE_SHA", &sha)
            .output()
            .unwrap()
    };

    let installed = run("install");
    assert!(
        installed.status.success(),
        "{}",
        String::from_utf8_lossy(&installed.stderr)
    );
    assert!(
        !std::fs::symlink_metadata(&cli)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert!(
        std::fs::read_to_string(&cli)
            .unwrap()
            .contains("codexhost self-hosted wrapper")
    );
    assert!(
        std::fs::read_to_string(old_root.join("bin/codexhost"))
            .unwrap()
            .contains("new-launcher")
    );
    let installed_calls = std::fs::read_to_string(home.join("remote_calls")).unwrap();
    assert!(
        installed_calls
            .lines()
            .any(|line| line.contains("--codexhost-remote install --native-host shared")),
        "{installed_calls}"
    );

    // Official installs provide a symlink into the install directory. Updating
    // must replace the link with the wrapper without overwriting the new launcher.
    std::fs::remove_file(&cli).unwrap();
    std::os::unix::fs::symlink(old_root.join("bin/codexhost"), &cli).unwrap();
    std::fs::create_dir_all(home.join(".codexhost/remote")).unwrap();
    std::fs::write(home.join(".codexhost/remote/manifest.json"), "{}").unwrap();
    std::fs::remove_file(home.join("remote_calls")).unwrap();
    let updated = run("update");
    assert!(
        updated.status.success(),
        "{}",
        String::from_utf8_lossy(&updated.stderr)
    );
    assert!(
        !std::fs::symlink_metadata(&cli)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert!(
        std::fs::read_to_string(&cli)
            .unwrap()
            .contains("codexhost self-hosted wrapper")
    );
    assert!(
        std::fs::read_to_string(old_root.join("bin/codexhost"))
            .unwrap()
            .contains("new-launcher")
    );
    let updated_calls = std::fs::read_to_string(home.join("remote_calls")).unwrap();
    assert!(
        !updated_calls.contains("--native-host shared"),
        "{updated_calls}"
    );
    assert!(
        updated_calls
            .lines()
            .any(|line| line.contains("--codexhost-remote install --node")),
        "{updated_calls}"
    );
    assert!(
        updated_calls
            .lines()
            .any(|line| line.contains("--codexhost-remote stop")),
        "{updated_calls}"
    );
    assert!(
        updated_calls
            .lines()
            .any(|line| line.contains("--codexhost-remote start")),
        "{updated_calls}"
    );
    let wrapper_output = Command::new(&cli)
        .arg("version-check")
        .env("HOME", &home)
        .output()
        .unwrap();
    assert!(wrapper_output.status.success());
    assert!(
        std::fs::read_to_string(home.join("launcher_calls"))
            .unwrap()
            .contains("new-launcher version-check")
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn self_hosted_wrapper_runs_macos_harness_brokers_and_keeps_remote_status_clean() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codexhost-ssh-macbroker-{}-{unique}",
        std::process::id()
    ));
    let home = root.join("home");
    let mut r = request();
    r.action = "install".into();
    r.version = Some("1.2.3".into());
    let generated = script(&r).unwrap();
    let wrapper = generated
        .split("<<'CODEXHOST_WRAPPER'\n")
        .nth(1)
        .unwrap()
        .split("\nCODEXHOST_WRAPPER\n")
        .next()
        .unwrap();
    let wrapper_path = home.join(".local/bin/codexhost");
    std::fs::create_dir_all(wrapper_path.parent().unwrap()).unwrap();
    executable(&wrapper_path, wrapper);

    let resources = home.join("Applications/codexhost.app/Contents/Resources");
    std::fs::create_dir_all(resources.join("app")).unwrap();
    std::fs::create_dir_all(resources.join("runtime")).unwrap();
    std::fs::create_dir_all(resources.join("libexec")).unwrap();
    std::fs::write(resources.join("app/host-runtime.mjs"), "// runtime\n").unwrap();
    executable(
        &resources.join("runtime/node"),
        r#"#!/bin/sh
printf '%s\n' "$*" >> "$HOME/remote_calls"
if [ "$3" = status ]; then printf '%s\n' '{"protocol":"codexhost"}'; fi
exit 0
"#,
    );
    executable(
        &resources.join("libexec/codexhost-shim"),
        "#!/bin/sh\nexit 0\n",
    );
    let mac_bin = home.join("Applications/codexhost.app/Contents/MacOS/codexhost");
    std::fs::create_dir_all(mac_bin.parent().unwrap()).unwrap();
    executable(
        &mac_bin,
        r#"#!/bin/sh
printf '%s\n' "$*" >> "$HOME/broker_calls"
if [ "$2" = status ]; then echo "broker $2 for $*"; fi
exit 0
"#,
    );

    let run = |action: &str| {
        Command::new(&wrapper_path)
            .args(["remote", action])
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap()
    };
    for action in ["install", "uninstall", "stop"] {
        let output = run(action);
        assert!(
            output.status.success(),
            "{action}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let status = run("status");
    assert!(status.status.success());
    assert_eq!(
        String::from_utf8_lossy(&status.stdout),
        "{\"protocol\":\"codexhost\"}\n"
    );
    assert!(String::from_utf8_lossy(&status.stderr).contains("broker status for"));

    let calls = std::fs::read_to_string(home.join("broker_calls")).unwrap();
    let node = resources.join("runtime/node");
    let runtime = resources.join("app/host-runtime.mjs");
    for action in ["install", "status", "uninstall", "stop"] {
        let lines: Vec<_> = calls
            .lines()
            .filter(|line| line.starts_with(&format!("broker {action} ")))
            .collect();
        assert_eq!(lines.len(), 6, "{action}: {calls}");
        assert_eq!(
            lines
                .iter()
                .filter(|line| !line.contains("--harness"))
                .count(),
            1,
            "{action}: {calls}"
        );
        for line in lines {
            assert!(
                line.contains(&format!("--node {}", node.display())),
                "{line}"
            );
            assert!(
                line.contains(&format!("--host-runtime {}", runtime.display())),
                "{line}"
            );
        }
        for harness in [
            "antigravity",
            "codebuddy",
            "workbuddy",
            "workbuddy-cn",
            "cursor-cli",
        ] {
            assert!(
                calls.lines().any(|line| {
                    line.starts_with(&format!("broker {action} "))
                        && line.contains(&format!("--harness {harness} "))
                }),
                "{action}: missing {harness}"
            );
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}
