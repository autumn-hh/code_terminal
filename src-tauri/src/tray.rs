use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewWindow, WindowEvent,
};

use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_ALREADY_EXISTS, WAIT_OBJECT_0},
    System::Threading::{CreateEventW, SetEvent, WaitForSingleObject, INFINITE},
};

pub fn claim_main_window() -> std::io::Result<Option<OwnedHandle>> {
    claim_event(r"Local\com.local.opencode-workbench.main.activate")
}

fn claim_event(name: &str) -> std::io::Result<Option<OwnedHandle>> {
    let name: Vec<_> = name.encode_utf16().chain([0]).collect();
    // Atomic create-or-open. An auto-reset event remembers a launch during WebView startup.
    let raw = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) };
    let status = unsafe { GetLastError() };
    if raw.is_null() {
        return Err(std::io::Error::from_raw_os_error(status as i32));
    }
    // CreateEventW returns a new owned handle even when opening an existing event.
    let event = unsafe { OwnedHandle::from_raw_handle(raw) };
    if status != ERROR_ALREADY_EXISTS {
        return Ok(Some(event));
    }
    if unsafe { SetEvent(event.as_raw_handle()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(None)
}

pub fn listen_for_activation(app: AppHandle, event: OwnedHandle) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("main-activation".into())
        .spawn(move || {
            // The listener owns the handle for the lifetime of this desktop process.
            while unsafe { WaitForSingleObject(event.as_raw_handle(), INFINITE) } == WAIT_OBJECT_0 {
                restore(&app);
            }
        })?;
    Ok(())
}

#[test]
fn duplicate_launch_signals_owner_before_startup_and_allows_restart() {
    let name = format!(r"Local\code-terminal-test-{}", uuid::Uuid::new_v4());
    let owner = claim_event(&name).unwrap().unwrap();
    for _ in 0..2 {
        assert!(claim_event(&name).unwrap().is_none());
        assert_eq!(
            unsafe { WaitForSingleObject(owner.as_raw_handle(), 0) },
            WAIT_OBJECT_0
        );
    }
    drop(owner);
    assert!(claim_event(&name).unwrap().is_some());
}

fn restore(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn install(window: WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    let app = window.app_handle();
    let icon = app.default_window_icon().ok_or("缺少应用图标")?;
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Code Terminal", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    TrayIconBuilder::new()
        .icon(icon.clone())
        .tooltip("Code Terminal")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => restore(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore(tray.app_handle());
            }
        })
        .build(app)?;

    // Intercept close only after a restore path exists. Keep the WebView and PTYs alive.
    let main = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if main.hide().is_err() {
                let _ = main.minimize();
            }
        }
    });
    Ok(())
}
