//! Compare the actual worktree at Codex turn boundaries, including shell edits.
use git2::{DiffOptions, IndexAddOption, Oid, Patch, Repository};
use serde::Serialize;
use std::path::PathBuf;

#[derive(Clone)]
pub(crate) struct TurnFileSnapshot {
    root: PathBuf,
    tree: Oid,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnFileChange {
    file_path: String,
    added_line_count: usize,
    removed_line_count: usize,
}

pub(crate) fn snapshot(project_path: &str) -> Result<TurnFileSnapshot, String> {
    let repo = Repository::discover(project_path).map_err(|e| e.to_string())?;
    let root = repo.workdir().ok_or("仓库没有工作区")?.to_path_buf();
    let mut index = repo.index().map_err(|e| e.to_string())?;
    // Only mutate the in-memory index: preserve the user's staged state on disk.
    index.update_all(["*"], None).map_err(|e| e.to_string())?;
    index
        .add_all(["*"], IndexAddOption::DEFAULT, None)
        .map_err(|e| e.to_string())?;
    let tree = index.write_tree().map_err(|e| e.to_string())?;
    Ok(TurnFileSnapshot { root, tree })
}

pub(crate) fn changes(before: &TurnFileSnapshot) -> Result<Vec<TurnFileChange>, String> {
    let after = snapshot(before.root.to_string_lossy().as_ref())?;
    let repo = Repository::open(&before.root).map_err(|e| e.to_string())?;
    let old_tree = repo.find_tree(before.tree).map_err(|e| e.to_string())?;
    let new_tree = repo.find_tree(after.tree).map_err(|e| e.to_string())?;
    let mut options = DiffOptions::new();
    let diff = repo
        .diff_tree_to_tree(Some(&old_tree), Some(&new_tree), Some(&mut options))
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for (i, delta) in diff.deltas().enumerate() {
        let Some(path) = delta.new_file().path().or_else(|| delta.old_file().path()) else {
            continue;
        };
        let (added, removed) = match Patch::from_diff(&diff, i).map_err(|e| e.to_string())? {
            Some(patch) => {
                let (_, additions, deletions) = patch.line_stats().map_err(|e| e.to_string())?;
                (additions, deletions)
            }
            None => (0, 0),
        };
        out.push(TurnFileChange {
            file_path: before.root.join(path).to_string_lossy().into_owned(),
            added_line_count: added,
            removed_line_count: removed,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn captures_created_and_deleted_files_but_skips_ignored_files() {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repository::init(dir.path()).unwrap();
        fs::write(dir.path().join(".gitignore"), "ignored.txt\n").unwrap();
        fs::write(dir.path().join("remove.txt"), "old\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new(".gitignore")).unwrap();
        index.add_path(std::path::Path::new("remove.txt")).unwrap();
        index.write().unwrap();
        let baseline = snapshot(dir.path().to_str().unwrap()).unwrap();
        fs::remove_file(dir.path().join("remove.txt")).unwrap();
        fs::write(dir.path().join("new.txt"), "new\n").unwrap();
        fs::write(dir.path().join("ignored.txt"), "ignored\n").unwrap();
        let entries = changes(&baseline).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .any(|entry| entry.file_path.ends_with("new.txt") && entry.added_line_count == 1));
        assert!(entries
            .iter()
            .any(|entry| entry.file_path.ends_with("remove.txt") && entry.removed_line_count == 1));
    }

    #[test]
    fn captures_shell_edits_without_including_preexisting_changes_or_touching_index() {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repository::init(dir.path()).unwrap();
        fs::write(dir.path().join("upload.sh"), "#!/bin/sh\n").unwrap();
        fs::write(dir.path().join("untouched.txt"), "existing\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new("upload.sh")).unwrap();
        index
            .add_path(std::path::Path::new("untouched.txt"))
            .unwrap();
        index.write().unwrap();
        let original_index = fs::read(repo.path().join("index")).unwrap();
        fs::write(dir.path().join("existing-untracked.txt"), "existing\n").unwrap();
        let baseline = snapshot(dir.path().to_str().unwrap()).unwrap();
        assert!(changes(&baseline).unwrap().is_empty());
        let status = std::process::Command::new("sh")
            .args(["-c", "printf 'echo hello\\n' >> upload.sh"])
            .current_dir(dir.path())
            .status()
            .unwrap();
        assert!(status.success());
        let changed = changes(&baseline).unwrap();
        assert_eq!(changed.len(), 1);
        assert!(changed[0].file_path.ends_with("upload.sh"));
        assert_eq!(
            (changed[0].added_line_count, changed[0].removed_line_count),
            (1, 0)
        );
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), original_index);
    }
}
