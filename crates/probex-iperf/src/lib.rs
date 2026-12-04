//! iperf3 integration: argv building, execution, live streaming, analysis
//! and Markdown reports.
//!
//! A port of `app/desktop/iperf-model.js` plus the iperf section of
//! `app-server.js`. The `/api/iperf/*` routes map onto [`status`], [`run`],
//! [`start_stream`] (+ [`sse_frame`]), [`probe_request`], [`report`] and
//! [`save_report`]; every payload has the shape the Node server sent.

// Every route returns `probex_domain::Result`; its error type is shared by all
// crates and deliberately not boxed.
#![allow(clippy::result_large_err)]

pub mod js;
pub mod model;
pub mod runner;

pub use model::*;
pub use runner::*;
