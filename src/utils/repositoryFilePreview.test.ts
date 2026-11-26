import { describe, expect, test } from "bun:test";
import {
  isMonacoSupportedFilePath,
  isRepositoryBinaryPreviewPath,
  mediaMimeType,
  isRepositoryExternalDefaultAppPath,
  monacoLanguageFromRepositoryPath,
  shouldOpenRepositoryFileInMonaco,
} from "./repositoryFilePreview";

describe("shouldOpenRepositoryFileInMonaco", () => {
  test("allows unknown text-like extensions", () => {
    expect(shouldOpenRepositoryFileInMonaco("src/foo.bar")).toBe(true);
    expect(shouldOpenRepositoryFileInMonaco("Makefile")).toBe(true);
    expect(shouldOpenRepositoryFileInMonaco(".env.local")).toBe(true);
  });

  test("blocks dedicated preview and external app paths", () => {
    expect(shouldOpenRepositoryFileInMonaco("a.png")).toBe(false);
    expect(shouldOpenRepositoryFileInMonaco("a.pdf")).toBe(false);
    expect(shouldOpenRepositoryFileInMonaco("a.docx")).toBe(false);
    expect(shouldOpenRepositoryFileInMonaco("a.mp4")).toBe(false);
    expect(shouldOpenRepositoryFileInMonaco("sheet.xlsx")).toBe(false);
    expect(shouldOpenRepositoryFileInMonaco("deck.pptx")).toBe(false);
  });
});

describe("isRepositoryExternalDefaultAppPath", () => {
  test("detects video excel ppt", () => {
    expect(isRepositoryExternalDefaultAppPath("clip.mov")).toBe(false);
    expect(isRepositoryExternalDefaultAppPath("clip.mkv")).toBe(true);
    expect(isRepositoryExternalDefaultAppPath("data.csv")).toBe(true);
    expect(isRepositoryExternalDefaultAppPath("slides.ppt")).toBe(true);
    expect(isRepositoryExternalDefaultAppPath("readme.md")).toBe(false);
  });
});

describe("isMonacoSupportedFilePath", () => {
  test("matches shouldOpenRepositoryFileInMonaco", () => {
    expect(isMonacoSupportedFilePath("unknown.ext")).toBe(true);
    expect(isMonacoSupportedFilePath("video.webm")).toBe(false);
  });
});

describe("monacoLanguageFromRepositoryPath", () => {
  test("falls back to plaintext for unknown extensions", () => {
    expect(monacoLanguageFromRepositoryPath("foo.xyz")).toBe("plaintext");
    expect(monacoLanguageFromRepositoryPath("src/main.ts")).toBe("typescript");
  });

  test("maps Java / JVM / YAML / XML / backend config files to valid Monaco languages", () => {
    expect(monacoLanguageFromRepositoryPath("src/main/java/com/acme/App.java")).toBe("java");
    expect(monacoLanguageFromRepositoryPath("src/main/kotlin/com/acme/App.kt")).toBe("kotlin");
    expect(monacoLanguageFromRepositoryPath("build.gradle.kts")).toBe("kotlin");
    expect(monacoLanguageFromRepositoryPath("build.gradle")).toBe("java");
    expect(monacoLanguageFromRepositoryPath("Jenkinsfile")).toBe("java");
    expect(monacoLanguageFromRepositoryPath("src/main/scala/Main.scala")).toBe("scala");
    expect(monacoLanguageFromRepositoryPath("src/main/resources/application.yaml")).toBe("yaml");
    expect(monacoLanguageFromRepositoryPath("src/main/resources/application-prod.yml")).toBe("yaml");
    expect(monacoLanguageFromRepositoryPath("pom.xml")).toBe("xml");
    expect(monacoLanguageFromRepositoryPath("src/main/resources/mapper/UserMapper.xml")).toBe("xml");
    expect(monacoLanguageFromRepositoryPath("schema/order.xsd")).toBe("xml");
    expect(monacoLanguageFromRepositoryPath("web/index.jsp")).toBe("xml");
    expect(monacoLanguageFromRepositoryPath("src/main/resources/application.properties")).toBe("ini");
    expect(monacoLanguageFromRepositoryPath("Cargo.toml")).toBe("ini");
    expect(monacoLanguageFromRepositoryPath(".env.production")).toBe("ini");
    expect(monacoLanguageFromRepositoryPath("api/user.proto")).toBe("protobuf");
    expect(monacoLanguageFromRepositoryPath("schema/user.graphql")).toBe("graphql");
    expect(monacoLanguageFromRepositoryPath("db/migration/V1__init.sql")).toBe("sql");
    expect(monacoLanguageFromRepositoryPath("Dockerfile.prod")).toBe("dockerfile");
    expect(monacoLanguageFromRepositoryPath("infra/main.tf")).toBe("hcl");
    expect(monacoLanguageFromRepositoryPath("scripts/deploy.rb")).toBe("ruby");
    expect(monacoLanguageFromRepositoryPath("src/Program.cs")).toBe("csharp");
    expect(monacoLanguageFromRepositoryPath("native/bridge.hpp")).toBe("cpp");
  });
});


describe("media preview", () => {
  test("routes common media to preview with the correct MIME type", () => {
    expect(isRepositoryBinaryPreviewPath("voice.MP3")).toBe(true);
    expect(isRepositoryBinaryPreviewPath("clip.mp4")).toBe(true);
    expect(mediaMimeType("voice.mp3")).toBe("audio/mpeg");
    expect(mediaMimeType("clip.webm")).toBe("video/webm");
  });
});
