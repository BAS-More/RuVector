//! CLI command implementations for RuvLLM
//!
//! This module contains all the subcommand implementations:
//! - `download` - Download models from HuggingFace Hub
//! - `list` - List available and downloaded models
//! - `info` - Show detailed model information
//! - `serve` - Start an OpenAI-compatible inference server
//! - `chat` - Interactive chat mode
//! - `benchmark` - Run performance benchmarks
//! - `quantize` - Quantize models to GGUF format

pub mod benchmark;
pub mod chat;
pub mod download;
pub mod info;
pub mod list;
pub mod quantize;
pub mod serve;

/// HuggingFace Hub client with hf-hub 0.3's `Api::new()` defaults.
///
/// hf-hub 0.4's `Api::new()` ignores `HF_HOME` and downloads one file at a time;
/// 0.3 resolved the cache from `HF_HOME` and used one download slot per CPU.
pub(crate) fn hf_api() -> anyhow::Result<hf_hub::api::tokio::Api> {
    use anyhow::Context;
    let max_files = std::thread::available_parallelism().map_or(1, |n| n.get());
    hf_hub::api::tokio::ApiBuilder::from_cache(hf_hub::Cache::from_env())
        .with_max_files(max_files)
        .build()
        .context("Failed to initialize HuggingFace API")
}
