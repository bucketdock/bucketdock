import { describe, it, expect } from "vitest";
import {
  endpointIdentity,
  numberedName,
  targetKey,
  selfCopyReason,
  browseUp,
  enterFolderPrefix,
  type CopyTarget,
} from "./copy-targets";

describe("endpointIdentity", () => {
  it("normalizes the host, default port and trailing slashes only", () => {
    const endpoint = endpointIdentity("https://STORAGE.example.:443/Account///");
    expect(endpoint).toBe(endpointIdentity("https://storage.example/Account"));
    expect(endpoint).not.toBe(endpointIdentity("https://storage.example/account"));
    expect(endpoint).not.toBe(endpointIdentity("https://storage.example:9000/Account"));
    expect(endpoint).not.toBe(endpointIdentity("http://storage.example/Account"));
    expect(endpointIdentity("")).toBe(endpointIdentity(null));
  });
});

const baseSelf: CopyTarget = {
  srcConnectionId: "c",
  srcBucket: "b",
  srcPrefix: "photos/",
  selectedKeys: ["photos/a.jpg", "photos/b.jpg"],
  dstConnectionId: "c",
  dstBucket: "b",
  dstPrefixRaw: "photos/",
};

describe("targetKey", () => {
  const key = "photos/2024/image.jpg";
  const single = { ...baseSelf, selectedKeys: [key], dstPrefixRaw: " archive/" };

  it("uses the selected item's name and preserves spaces in the destination", () => {
    expect(targetKey(single, key)).toBe(" archive/image.jpg");
  });

  it("preserves nested paths relative to the current folder for multiple selections", () => {
    const multiple = { ...single, selectedKeys: [key, "photos/other"] };
    expect(targetKey(multiple, key)).toBe(" archive/2024/image.jpg");
  });

  it.each(["photos/", "other/image.jpg"])("rejects a stale selection of %s", (source) => {
    expect(() => targetKey(single, source)).toThrow(/selection changed/i);
  });
});

describe("numberedName", () => {
  it.each([
    ["docs/a.txt", "docs/a (2).txt"],
    ["docs/a.tar.gz", "docs/a.tar (2).gz"],
    ["docs/.env", "docs/.env (2)"],
    ["docs/folder.name/", "docs/folder.name (2)/"],
  ])("numbers only the last segment of %s", (key, expected) => {
    expect(numberedName(key, 2)).toBe(expected);
  });
});

describe("selfCopyReason", () => {
  it("blocks copying into the same folder on the same bucket/connection", () => {
    expect(selfCopyReason(baseSelf)).toMatch(/overwrite the source/i);
  });

  it("allows copying to a different bucket on the same connection", () => {
    expect(selfCopyReason({ ...baseSelf, dstBucket: "other" })).toBeNull();
  });

  it("allows copying to a different connection", () => {
    expect(
      selfCopyReason({ ...baseSelf, dstConnectionId: "other" }),
    ).toBeNull();
  });

  it("allows copying to a sibling folder", () => {
    expect(
      selfCopyReason({ ...baseSelf, dstPrefixRaw: "archive/" }),
    ).toBeNull();
  });

  it("blocks copying into a destination inside one of the selected folders", () => {
    const t: CopyTarget = {
      ...baseSelf,
      srcPrefix: "",
      selectedKeys: ["folderA/"],
      dstPrefixRaw: "folderA/sub",
    };
    expect(selfCopyReason(t)).toMatch(/folderA\//);
  });

  it("does not block when the selected items are only files (not folders)", () => {
    const t: CopyTarget = {
      ...baseSelf,
      srcPrefix: "",
      selectedKeys: ["file.txt"],
      dstPrefixRaw: "elsewhere/",
    };
    expect(selfCopyReason(t)).toBeNull();
  });

  it("treats empty dstPrefix as bucket root and blocks if source was already root", () => {
    const t: CopyTarget = {
      ...baseSelf,
      srcPrefix: "",
      dstPrefixRaw: "",
      selectedKeys: ["a.txt"],
    };
    expect(selfCopyReason(t)).toMatch(/overwrite/i);
  });
});

describe("browseUp", () => {
  it("returns empty string at the bucket root", () => {
    expect(browseUp("")).toBe("");
  });

  it("strips one segment from a top-level folder", () => {
    expect(browseUp("photos/")).toBe("");
  });

  it("strips one segment from a deep folder", () => {
    expect(browseUp("photos/2024/holidays/")).toBe("photos/2024/");
    expect(browseUp("photos/2024/")).toBe("photos/");
  });

  it("is idempotent at the root", () => {
    expect(browseUp(browseUp(""))).toBe("");
  });
});

describe("enterFolderPrefix", () => {
  // Regression: the old copy-modal concatenated the listing prefix on top
  // of itself when drilling deeper, because folder keys returned by S3 are
  // already absolute. The new helper returns the folder key as-is.
  it("uses the folder key directly when drilling in", () => {
    expect(enterFolderPrefix("photos/")).toBe("photos/");
    expect(enterFolderPrefix("photos/2024/")).toBe("photos/2024/");
    expect(enterFolderPrefix("photos/2024/holidays/")).toBe(
      "photos/2024/holidays/",
    );
  });

  it("ensures a trailing slash even if the listing returned the bare key", () => {
    expect(enterFolderPrefix("photos")).toBe("photos/");
  });

  it("returns empty for empty input", () => {
    expect(enterFolderPrefix("")).toBe("");
  });
});
