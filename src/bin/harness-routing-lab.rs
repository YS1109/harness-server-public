//! Offline, opt-in experiment. Deliberately independent from the configured Harness client.
use clap::Parser;
use harness_server::{
    document::Documents,
    routing_lab::{self, Options},
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

#[derive(Parser)]
#[command(
    version,
    about = "Compare rule routing and experimental Tantivy BM25 on a local corpus; never contacts the service"
)]
struct Args {
    /// JSON map of managed Markdown paths to contents; one tenant only.
    #[arg(long)]
    corpus: PathBuf,
    #[arg(long)]
    suite: PathBuf,
    /// Explicit local corpus filter; does not grant access to any server namespace.
    #[arg(long, value_delimiter = ',', required = true, num_args = 1)]
    read_namespaces: Vec<String>,
    #[arg(long, default_value_t = 20)]
    iterations: usize,
    #[arg(long, default_value_t = 0.6)]
    min_coverage: f64,
    #[arg(long, default_value_t = 0.15)]
    min_margin: f64,
}
fn load<T: DeserializeOwned>(path: &Path, limit: u64) -> Result<T, Box<dyn std::error::Error>> {
    let mut bytes = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err("输入文件超过离线容量限制".into());
    }
    // Do not echo raw content or serde parse excerpts into error output.
    serde_json::from_slice(&bytes).map_err(|_| "输入文件必须为合法且符合结构的JSON".into())
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    let docs: Documents = load(&args.corpus, 16 * 1024 * 1024)?;
    let suite: Value = load(&args.suite, 2 * 1024 * 1024)?;
    let report = routing_lab::compare(
        &docs,
        &args.read_namespaces,
        &suite,
        Options {
            iterations: args.iterations,
            min_coverage: args.min_coverage,
            min_margin: args.min_margin,
        },
    )?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
