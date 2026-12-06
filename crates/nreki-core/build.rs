fn main() {
    // Node-API link setup, only for the addon build (feature "node").
    if std::env::var_os("CARGO_FEATURE_NODE").is_some() {
        napi_build::setup();
    }
}
