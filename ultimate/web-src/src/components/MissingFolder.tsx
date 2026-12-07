import type { FolderKind, Model } from '../types';
import { FOLDER_LABELS } from '../folders';

// Shown when the folder this page saves into was moved or renamed. The app no longer re-creates it at
// its old address (that used to leave a stray, empty copy on the Desktop), so you choose it again.
export function MissingFolder({ model, kind, onSettings }: { model: Model; kind: FolderKind; onSettings: () => void }) {
  if (!model.missingFolders?.includes(kind)) return null;
  return (
    <div className="callout">
      <div>
        <strong>
          {model.name}'s {FOLDER_LABELS[kind]} folder isn't there anymore
        </strong>
        <p className="small muted">{model.folders[kind]}</p>
      </div>
      <button type="button" className="btn small" onClick={onSettings}>
        Choose it again
      </button>
    </div>
  );
}
