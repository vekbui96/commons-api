/**
 * The app's files under the API's data folder (private ACL; never in the repo):
 *   <dataDir>/uploads/<projectId>/<uploadId>.<png|jpg|webp>
 *   <dataDir>/renders/<projectId>/<renderId>/{model.stl, model.3mf, iso.png, front.png, side.png, top.png, sheet.png}
 * Every path is built from validated ids only.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { PROJECT_ID, RENDER_ID, UPLOAD_ID } from "./model";
import type { ImageType } from "./images";

export const EXT: Record<ImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
export const RENDER_FILES = [
  "model.stl",
  "model.3mf",
  "iso.png",
  "front.png",
  "side.png",
  "top.png",
  "sheet.png",
] as const;
export type RenderFile = (typeof RENDER_FILES)[number];

function atomicWrite(file: string, data: Buffer) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

export function createStudioFiles(dataDir: string) {
  const check = (re: RegExp, id: string) => {
    if (!re.test(id)) throw new Error("bad id");
  };
  const uploadPath = (projectId: string, uploadId: string, mime: ImageType) => {
    check(PROJECT_ID, projectId);
    check(UPLOAD_ID, uploadId);
    return path.join(dataDir, "uploads", projectId, `${uploadId}.${EXT[mime]}`);
  };
  const renderDir = (projectId: string, renderId: string) => {
    check(PROJECT_ID, projectId);
    check(RENDER_ID, renderId);
    return path.join(dataDir, "renders", projectId, renderId);
  };
  return {
    dataDir,
    saveUpload(projectId: string, uploadId: string, mime: ImageType, bytes: Buffer) {
      atomicWrite(uploadPath(projectId, uploadId, mime), bytes);
    },
    readUpload(projectId: string, uploadId: string, mime: ImageType): Buffer | null {
      try {
        return readFileSync(uploadPath(projectId, uploadId, mime));
      } catch {
        return null;
      }
    },
    removeUpload(projectId: string, uploadId: string, mime: ImageType) {
      rmSync(uploadPath(projectId, uploadId, mime), { force: true });
    },
    saveRender(projectId: string, renderId: string, files: Record<RenderFile, Buffer>) {
      const dir = renderDir(projectId, renderId);
      for (const name of RENDER_FILES) atomicWrite(path.join(dir, name), files[name]);
    },
    readRender(projectId: string, renderId: string, name: RenderFile): Buffer | null {
      try {
        return readFileSync(path.join(renderDir(projectId, renderId), name));
      } catch {
        return null;
      }
    },
    removeRender(projectId: string, renderId: string) {
      rmSync(renderDir(projectId, renderId), { recursive: true, force: true });
    },
    removeProject(projectId: string) {
      check(PROJECT_ID, projectId);
      rmSync(path.join(dataDir, "uploads", projectId), { recursive: true, force: true });
      rmSync(path.join(dataDir, "renders", projectId), { recursive: true, force: true });
    },
  };
}

export type StudioFiles = ReturnType<typeof createStudioFiles>;
