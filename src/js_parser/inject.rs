//! `inject`: files whose exports every module of a bundle can name without an import.
//!
//! The bundler parses the files of `inject` first and makes an [`InjectedFiles`] of what they
//! export. Nothing writes it after that, and the parse of every other module reads it: see
//! `P::declare_injected_files`.

use crate::defines::{Define, DefineData, DotDefine, Flags};
use bun_ast::{E, ExprData, Ref};
use bun_core::strings;

pub struct InjectedFiles<'a> {
    files: Box<[InjectedFile<'a>]>,
    names_len: u32,
    has_dotted_names: bool,
}

pub struct InjectedFile<'a> {
    /// The file as the bundle parsed it. `source.index` is its module in the graph of the
    /// bundle's target: the import that the parser writes is for this module, and the bundler
    /// asks no plugin and no resolver about it.
    pub source: bun_ast::Source<'a>,
    /// What the file itself exports by name, in the order of the source. The names of an
    /// `export *` are not known when the file is parsed, so they are not here.
    pub exports: Box<[InjectedExport]>,
}

pub struct InjectedExport {
    /// `answer`, or a name with dots such as `process.cwd`, which stands for that property access.
    pub name: Box<[u8]>,
    /// `Scope::get_member_hash` of the name: every module looks every name up in its scope.
    pub member_hash: u32,
    /// Where the file exports the name. Only the message for an assignment to the name reads it.
    pub loc: bun_ast::Loc,
}

impl InjectedExport {
    pub fn new(name: &[u8], loc: bun_ast::Loc) -> InjectedExport {
        InjectedExport {
            name: Box::from(name),
            member_hash: bun_ast::Scope::get_member_hash(name),
            loc,
        }
    }
}

impl<'a> InjectedFiles<'a> {
    pub fn new(files: Box<[InjectedFile<'a>]>) -> InjectedFiles<'a> {
        let mut names_len: u32 = 0;
        let mut has_dotted_names = false;
        for file in files.iter() {
            names_len += file.exports.len() as u32;
            has_dotted_names = has_dotted_names
                || file
                    .exports
                    .iter()
                    .any(|export| strings::contains_char(&export.name, b'.'));
        }
        InjectedFiles {
            files,
            names_len,
            has_dotted_names,
        }
    }

    #[inline]
    pub fn files(&self) -> &[InjectedFile<'a>] {
        &self.files
    }

    /// The names of all files, in the order of the symbols that the parser gives them.
    pub fn exports(&self) -> impl Iterator<Item = &InjectedExport> {
        self.files.iter().flat_map(|file| file.exports.iter())
    }

    /// The number of names in all files. The parser gives the names consecutive symbols, in the
    /// order of `files` and of `exports`.
    #[inline]
    pub fn names_len(&self) -> u32 {
        self.names_len
    }

    #[inline]
    pub fn has_dotted_names(&self) -> bool {
        self.has_dotted_names
    }

    /// The `index`th name, counted over all files.
    pub fn name_at(&self, mut index: u32) -> Option<(&InjectedFile<'a>, &InjectedExport)> {
        for file in self.files.iter() {
            let len = file.exports.len() as u32;
            if index < len {
                return Some((file, &file.exports[index as usize]));
            }
            index -= len;
        }
        None
    }

    /// The index of the first export with this name, counted over all files.
    pub fn index_of_name(&self, name: &[u8]) -> Option<u32> {
        self.exports()
            .position(|export| *export.name == *name)
            .map(|index| index as u32)
    }

    /// The index of the first export whose name is `parts` joined with dots, counted over
    /// all files.
    pub fn index_of_path(&self, parts: &[&[u8]]) -> Option<u32> {
        self.exports()
            .position(|export| strings::split(&export.name, b".").eq(parts.iter().copied()))
            .map(|index| index as u32)
    }

    /// `define` with one more row for each name with dots: the property access `process.cwd`
    /// becomes the identifier whose name is `process.cwd`, which is what the parser declares
    /// for that export. A key that `define` has with a value stays as it is: `define` wins.
    pub fn define_with_dotted_names(&self, define: &Define) -> Box<Define> {
        let mut with_names = Box::new(Define {
            identifiers: define.identifiers.clone(),
            dots: define.dots.clone(),
            dots_filter: define.dots_filter.clone(),
            drop_debugger: define.drop_debugger,
            user_hash: define.user_hash,
        });
        for export in self.exports() {
            let Some(last_dot) = strings::last_index_of_char(&export.name, b'.') else {
                continue;
            };
            let parts: Vec<Box<[u8]>> = strings::split(&export.name, b".")
                .map(Box::<[u8]>::from)
                .collect();
            let data = DefineData {
                value: ExprData::EIdentifier(E::Identifier::init(Ref::NONE)),
                original_name: Some(export.name.clone()),
                flags: Flags::default(),
            };
            let key = &export.name[last_dot + 1..];
            with_names.dots_filter.insert(key);
            match with_names.dots.get_mut(key) {
                Some(rows) => {
                    match rows
                        .iter_mut()
                        .find(|row| crate::defines::are_parts_equal(&row.parts, &parts))
                    {
                        Some(row) if row.data.valueless() => row.data = data,
                        Some(_) => {}
                        None => rows.push(DotDefine { parts, data }),
                    }
                }
                None => {
                    bun_core::handle_oom(with_names.dots.put(key, vec![DotDefine { parts, data }]));
                }
            }
        }
        with_names
    }
}
