//! HarmonyOS 原生二维码扫描桥接：经 `@ohos-rs/ability` 的 `ScanBridgePlugin`
//! （`hghubx.scan`）调起 `@kit.ScanKit` 默认扫码界面（`scanBarcode.startScanForResult`）。

use std::sync::atomic::{AtomicBool, Ordering};

use napi_derive_ohos::napi;
use openharmony_ability::{
    impl_bridge_napi_type, AsyncBridge, BridgeCallOptions, BridgeContextRequirement, BridgePlugin,
    OpenHarmonyApp,
};

const MAX_QR_PAYLOAD_BYTES: usize = 64 * 1024;
const MAX_DETAIL_CHARS: usize = 64;

static SCAN_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct ScanInFlightGuard;

impl Drop for ScanInFlightGuard {
    fn drop(&mut self) {
        SCAN_IN_FLIGHT.store(false, Ordering::Release);
    }
}

pub struct ScanBridgePlugin;

impl BridgePlugin for ScanBridgePlugin {
    type Mode = AsyncBridge;

    const ID: &'static str = "hghubx.scan";
    const REQUIRED_CONTEXTS: &'static [BridgeContextRequirement] =
        &[BridgeContextRequirement::Ability];
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ScanQrRequest {
    pub enable_album: bool,
}

impl_bridge_napi_type!(ScanQrRequest, "hghubx.scan.QrRequest");

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ScanQrResponse {
    pub outcome: String,
    pub value: String,
    pub detail: String,
}

impl_bridge_napi_type!(ScanQrResponse, "hghubx.scan.QrResponse");

fn sanitize_detail(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(MAX_DETAIL_CHARS)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// 在 OpenHarmony Ability `module.init()` 返回前登记插件声明，供 ArkTS `BridgeHost` 激活对应的 `LazyPlugin`。
pub fn register(ohos_app: &OpenHarmonyApp) {
    if matches!(ohos_app.registered_plugin::<ScanBridgePlugin>(), Ok(None)) {
        if let Err(e) = ohos_app.register_plugin(ScanBridgePlugin) {
            eprintln!("[ohos] failed to register hghubx.scan: {e}");
        }
    }
}

pub async fn scan_qr() -> crate::NativeQrScanResult {
    if SCAN_IN_FLIGHT
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return crate::NativeQrScanResult {
            outcome: "busy".to_string(),
            value: None,
            detail: None,
        };
    }
    let _guard = ScanInFlightGuard;

    let Some(ohos_app) = tauri::ohos::APP.lock().ok().and_then(|guard| guard.clone()) else {
        return crate::NativeQrScanResult {
            outcome: "unavailable".to_string(),
            value: None,
            detail: None,
        };
    };
    let Ok(bridge) = ohos_app.bridge() else {
        return crate::NativeQrScanResult {
            outcome: "unavailable".to_string(),
            value: None,
            detail: None,
        };
    };

    match bridge
        .call_async::<ScanBridgePlugin, ScanQrRequest, ScanQrResponse>(
            "scan-qr",
            ScanQrRequest { enable_album: true },
            BridgeCallOptions::for_user_interaction(),
        )
        .await
    {
        Ok(resp) => match resp.outcome.as_str() {
            "ok" => {
                let trimmed = resp.value.trim();
                if trimmed.is_empty() || trimmed.len() > MAX_QR_PAYLOAD_BYTES {
                    crate::NativeQrScanResult {
                        outcome: "error".to_string(),
                        value: None,
                        detail: Some("payload_invalid".to_string()),
                    }
                } else {
                    crate::NativeQrScanResult {
                        outcome: "ok".to_string(),
                        value: Some(trimmed.to_string()),
                        detail: None,
                    }
                }
            }
            "cancelled" | "unavailable" | "busy" | "error" => crate::NativeQrScanResult {
                outcome: resp.outcome,
                value: None,
                detail: sanitize_detail(&resp.detail),
            },
            _ => crate::NativeQrScanResult {
                outcome: "error".to_string(),
                value: None,
                detail: None,
            },
        },
        Err(e) => {
            let lower = e.to_string().to_ascii_lowercase();
            let outcome = if lower.contains("not installed") || lower.contains("not supported") {
                "unavailable"
            } else if lower.contains("cancel")
                || lower.contains("closed")
                || lower.contains("inactive")
            {
                "cancelled"
            } else {
                "error"
            };
            crate::NativeQrScanResult {
                outcome: outcome.to_string(),
                value: None,
                detail: None,
            }
        }
    }
}
