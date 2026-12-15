//! The report of `bun build --analyze` and `Bun.analyzeMetafile()`: every output file of a
//! metafile with the inputs it is made of, largest first, in the layout of esbuild's `--analyze`.
//!
//! ```text
//!   out/index.js                            1.42 MB  100.0%
//!    ├ node_modules/react-dom/index.js      1.31 MB   92.3%
//!    └ src/index.tsx                       412 bytes    0.0%
//! ```
//!
//! With `verbose`, each input is followed by the chain of imports that leads to it from an entry
//! point, which is why it is in the bundle.

use bun_collections::StringHashMap;
use bun_core::fmt as bfmt;
use bun_core::strings;
use bun_sort::SharedSort as _;

use super::metafile_builder::{JsonObject, JsonParser, JsonValue};

#[derive(Clone, Copy)]
pub struct Options {
    /// Also print, below each input, the imports that lead to it from an entry point.
    pub verbose: bool,
    /// Write ANSI escape codes.
    pub color: bool,
}

struct Input<'a> {
    name: &'a [u8],
    bytes: u64,
}

struct Output<'a> {
    name: &'a [u8],
    bytes: u64,
    entry_point: Option<&'a [u8]>,
    inputs: Vec<Input<'a>>,
}

/// How the walk from the entry points reaches an input: the importer on a shortest way to it.
#[derive(Clone, Copy)]
struct Reached<'a> {
    parent: &'a [u8],
    depth: u32,
}

type ImportGraph<'a> = StringHashMap<Reached<'a>>;

struct Row {
    /// A file under its output, or an importer under the file it imports.
    first: Vec<u8>,
    /// The size and the share of the output. An importer has neither.
    columns: Option<(String, String)>,
    first_width: usize,
    is_output: bool,
}

fn bytes_of(object: &JsonObject, key: &[u8]) -> u64 {
    match object.get(key) {
        Some(JsonValue::Integer(bytes)) => u64::try_from(*bytes).unwrap_or(0),
        _ => 0,
    }
}

/// As the summary of `bun build` prints a size.
fn size_text(bytes: u64) -> String {
    bfmt::size(
        usize::try_from(bytes).unwrap_or(usize::MAX),
        Default::default(),
    )
    .to_string()
}

/// Largest first, and by name where the sizes are equal.
fn by_size_then_name(a: (u64, &[u8]), b: (u64, &[u8])) -> core::cmp::Ordering {
    b.0.cmp(&a.0).then_with(|| a.1.cmp(b.1))
}

/// For every input that `entry_points` reach, the importer that is the fewest imports away from
/// one of them.
fn import_graph<'a>(
    imports_of: &StringHashMap<Vec<&'a [u8]>>,
    entry_points: &[&'a [u8]],
) -> ImportGraph<'a> {
    let mut graph = ImportGraph::default();
    let mut worklist: Vec<&'a [u8]> = entry_points.to_vec();
    for entry_point in entry_points {
        graph.put(
            entry_point,
            Reached {
                parent: b"",
                depth: 0,
            },
        );
    }
    while let Some(importer) = worklist.pop() {
        let depth = graph.get(importer).map_or(0, |reached| reached.depth) + 1;
        let Some(imports) = imports_of.get(importer) else {
            continue;
        };
        for &imported in imports {
            if graph
                .get(imported)
                .is_none_or(|reached| reached.depth > depth)
            {
                graph.put(
                    imported,
                    Reached {
                        parent: importer,
                        depth,
                    },
                );
                worklist.push(imported);
            }
        }
    }
    graph
}

/// Returns the report for a metafile in the format of esbuild, which is what `--metafile` and
/// `Bun.build({ metafile: true })` write. `Err(InvalidJSON)` if it is not one.
pub fn analyze(metafile_json: &[u8], options: Options) -> crate::Result<Box<[u8]>> {
    let root = JsonParser::parse(metafile_json).map_err(|()| crate::Error::InvalidJSON)?;
    let JsonValue::Object(root) = &root else {
        return Err(crate::Error::InvalidJSON);
    };
    let Some(JsonValue::Object(outputs_object)) = root.get(b"outputs") else {
        return Err(crate::Error::InvalidJSON);
    };

    let mut outputs: Vec<Output> = Vec::new();
    let mut entry_points: Vec<&[u8]> = Vec::new();
    for (name, output) in outputs_object.iter() {
        let JsonValue::Object(output) = output else {
            continue;
        };
        let entry_point = match output.get(b"entryPoint") {
            Some(JsonValue::String(entry_point)) => Some(&entry_point[..]),
            _ => None,
        };
        entry_points.extend(entry_point);
        // A source map is not made of the inputs.
        if name.ends_with(b".map") {
            continue;
        }
        let mut inputs: Vec<Input> = Vec::new();
        if let Some(JsonValue::Object(inputs_object)) = output.get(b"inputs") {
            for (input_name, input) in inputs_object.iter() {
                let JsonValue::Object(input) = input else {
                    continue;
                };
                inputs.push(Input {
                    name: input_name,
                    bytes: bytes_of(input, b"bytesInOutput"),
                });
            }
        }
        inputs.shared_sort_by(|a, b| by_size_then_name((a.bytes, a.name), (b.bytes, b.name)));
        outputs.push(Output {
            name,
            bytes: bytes_of(output, b"bytes"),
            entry_point,
            inputs,
        });
    }
    outputs.shared_sort_by(|a, b| by_size_then_name((a.bytes, a.name), (b.bytes, b.name)));

    // Only the import paths of `verbose` read the graph.
    let mut imports_of: StringHashMap<Vec<&[u8]>> = StringHashMap::default();
    if options.verbose
        && let Some(JsonValue::Object(inputs_object)) = root.get(b"inputs")
    {
        for (name, input) in inputs_object.iter() {
            let JsonValue::Object(input) = input else {
                continue;
            };
            let Some(JsonValue::Array(imports)) = input.get(b"imports") else {
                continue;
            };
            let mut imported: Vec<&[u8]> = Vec::new();
            for import in imports {
                let JsonValue::Object(import) = import else {
                    continue;
                };
                // An external import leaves the bundle. One that was split into another output
                // file is external too: that file has its own entry point.
                if matches!(import.get(b"external"), Some(JsonValue::Bool(true))) {
                    continue;
                }
                if let Some(JsonValue::String(path)) = import.get(b"path") {
                    imported.push(path);
                }
            }
            imports_of.put(name, imported);
        }
    }
    let graph_of_all_entry_points = if options.verbose {
        import_graph(&imports_of, &entry_points)
    } else {
        ImportGraph::default()
    };

    let (bold, dim, reset): (&[u8], &[u8], &[u8]) = if options.color {
        (b"\x1b[1m", b"\x1b[2m", b"\x1b[0m")
    } else {
        (b"", b"", b"")
    };
    let width_of = strings::visible::width::exclude_ansi_colors::utf8;

    let mut rows: Vec<Row> = Vec::new();
    for output in &outputs {
        // The summary of `bun build` leaves the `./` out too.
        let name = output.name.strip_prefix(b"./").unwrap_or(output.name);
        rows.push(Row {
            first: name.to_vec(),
            columns: Some((size_text(output.bytes), "100.0%".to_owned())),
            first_width: width_of(name),
            is_output: true,
        });

        // The import paths of an entry point start at that entry point, and the ones of a chunk
        // that several entry points share start at any of them.
        let graph_of_entry_point = output
            .entry_point
            .filter(|_| options.verbose)
            .map(|entry_point| import_graph(&imports_of, &[entry_point]));
        let graph = graph_of_entry_point
            .as_ref()
            .unwrap_or(&graph_of_all_entry_points);

        for (i, input) in output.inputs.iter().enumerate() {
            let is_last = i + 1 == output.inputs.len();
            let first = [if is_last { " └ " } else { " ├ " }.as_bytes(), input.name].concat();
            let share = if output.bytes == 0 {
                0.0
            } else {
                100.0 * input.bytes as f64 / output.bytes as f64
            };
            rows.push(Row {
                first_width: width_of(&first),
                first,
                columns: Some((size_text(input.bytes), format!("{share:.1}%"))),
                is_output: false,
            });

            if !options.verbose {
                continue;
            }
            let mut reached = graph.get(input.name).copied();
            let mut indent = 0;
            while let Some(Reached { parent, depth }) = reached
                && depth != 0
            {
                let mut importer: Vec<u8> = Vec::new();
                importer.extend_from_slice(if is_last { "   " } else { " │ " }.as_bytes());
                importer.extend_from_slice(dim);
                importer.resize(importer.len() + indent, b' ');
                importer.extend_from_slice(" └ ".as_bytes());
                importer.extend_from_slice(parent);
                importer.extend_from_slice(reset);
                rows.push(Row {
                    first: importer,
                    columns: None,
                    first_width: 0,
                    is_output: false,
                });
                reached = graph.get(parent).copied();
                indent += 3;
            }
        }
    }

    let (mut first_width, mut size_width, mut share_width) = (0, 0, 0);
    for row in &rows {
        if let Some((size, share)) = &row.columns {
            first_width = first_width.max(row.first_width);
            size_width = size_width.max(size.len());
            share_width = share_width.max(share.len());
        }
    }

    // The columns of `verbose` are joined by a line, so that the eye keeps its row across the
    // import paths.
    let write_fill = |report: &mut Vec<u8>, width: usize| {
        if options.verbose {
            report.extend_from_slice(dim);
            for _ in 0..=width {
                report.extend_from_slice("─".as_bytes());
            }
            report.extend_from_slice(reset);
        } else {
            report.resize(report.len() + width, b' ');
        }
    };

    let mut report: Vec<u8> = Vec::new();
    for row in &rows {
        if row.is_output {
            report.push(b'\n');
        }
        report.extend_from_slice(b"  ");
        let Some((size, share)) = &row.columns else {
            report.extend_from_slice(&row.first);
            report.push(b'\n');
            continue;
        };
        let write_column = |report: &mut Vec<u8>, text: &[u8]| {
            if row.is_output {
                report.extend_from_slice(bold);
                report.extend_from_slice(text);
                report.extend_from_slice(reset);
            } else {
                report.extend_from_slice(text);
            }
        };

        write_column(&mut report, &row.first);
        report.push(b' ');
        write_fill(
            &mut report,
            first_width - row.first_width + size_width - size.len(),
        );
        report.push(b' ');
        write_column(&mut report, size.as_bytes());
        report.push(b' ');
        write_fill(&mut report, share_width - share.len());
        report.push(b' ');
        write_column(&mut report, share.as_bytes());
        report.push(b'\n');
    }
    Ok(report.into_boxed_slice())
}
