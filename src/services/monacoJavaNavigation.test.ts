import { describe, expect, test } from "bun:test";
import { analyzeJavaSource } from "../utils/javaCodeAnalysis";
import {
  findJavaImplementations,
  findJavaSuperDeclarations,
  resolveJavaHoverAtPosition,
  resolveJavaNavigationAtPosition,
  resolveJavaSuperAtPosition,
  resolveJavaUsagesAtPosition,
  type JavaNavigationIo,
} from "./monacoJavaNavigation";

const FILES: Record<string, string> = {
  "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/service/codegen/CodegenService.java": `package cn.iocoder.yudao.module.infra.service.codegen;

import java.util.List;

public interface CodegenService {
    List<Long> createCodegenList(String author, CodegenCreateListReqVO reqVO);
}
`,
  "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/service/codegen/CodegenServiceImpl.java": `package cn.iocoder.yudao.module.infra.service.codegen;

import cn.iocoder.yudao.module.infra.dal.mysql.codegen.CodegenTableMapper;
import jakarta.annotation.Resource;
import org.springframework.stereotype.Service;

@Service
public class CodegenServiceImpl implements CodegenService {

    @Resource
    private CodegenTableMapper codegenTableMapper;

    @Override
    public List<Long> createCodegenList(String author, CodegenCreateListReqVO reqVO) {
        validateTable(reqVO);
        codegenTableMapper.selectByTableName(author);
        return List.of();
    }

    private void validateTable(CodegenCreateListReqVO reqVO) {
    }
}
`,
  "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/controller/admin/codegen/CodegenController.java": `package cn.iocoder.yudao.module.infra.controller.admin.codegen;

import cn.iocoder.yudao.module.infra.service.codegen.CodegenService;
import jakarta.annotation.Resource;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CodegenController {

    @Resource
    private CodegenService codegenService;

    public void create(CodegenCreateListReqVO reqVO) {
        codegenService.createCodegenList("admin", reqVO);
    }
}
`,
  "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/dal/mysql/codegen/CodegenTableMapper.java": `package cn.iocoder.yudao.module.infra.dal.mysql.codegen;

import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface CodegenTableMapper {
    Object selectByTableName(String tableName);
}
`,
  "yudao-module-infra/src/main/resources/mapper/codegen/CodegenTableMapper.xml": `<?xml version="1.0" encoding="UTF-8"?>
<mapper namespace="cn.iocoder.yudao.module.infra.dal.mysql.codegen.CodegenTableMapper">
    <select id="selectByTableName">
        SELECT * FROM infra_codegen_table
    </select>
</mapper>
`,
};

function createMockIo(): JavaNavigationIo {
  return {
    readFile: async (_repo, rel) => {
      const hit = FILES[rel];
      if (hit === undefined) throw new Error(`Not found: ${rel}`);
      return hit;
    },
    searchFiles: async (_repo, query) => {
      const q = query.toLowerCase();
      return Object.keys(FILES)
        .filter((p) => p.toLowerCase().includes(q))
        .map((path) => ({ path, isDir: false }));
    },
    searchContents: async (_repo, query) => {
      const q = query.toLowerCase();
      const out = [];
      for (const [path, content] of Object.entries(FILES)) {
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]!.toLowerCase().includes(q)) {
            out.push({ path, line: i + 1, preview: lines[i]!.trim() });
          }
        }
      }
      return out;
    },
  };
}

describe("monacoJavaNavigation", () => {
  const io = createMockIo();
  const servicePath =
    "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/service/codegen/CodegenService.java";
  const implPath =
    "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/service/codegen/CodegenServiceImpl.java";
  const controllerPath =
    "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/controller/admin/codegen/CodegenController.java";
  const mapperPath =
    "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/dal/mysql/codegen/CodegenTableMapper.java";
  const mapperXmlPath =
    "yudao-module-infra/src/main/resources/mapper/codegen/CodegenTableMapper.xml";

  test("jumps from interface method to implementation method", async () => {
    const targets = await findJavaImplementations(
      "/repo",
      servicePath,
      "CodegenService",
      { methodName: "createCodegenList", preferredParamCount: 2 },
      io,
    );
    expect(targets).toHaveLength(1);
    expect(targets[0]?.path).toBe(implPath);
    expect(targets[0]?.line).toBe(14);
    expect(targets[0]?.kind).toBe("implementation");
  });

  test("jumps from implementation method back to same-package interface method", async () => {
    const analysis = analyzeJavaSource(FILES[implPath]!);
    const implType = analysis.types[0]!;
    const targets = await findJavaSuperDeclarations(
      "/repo",
      implPath,
      analysis,
      implType,
      "createCodegenList",
      2,
      io,
    );
    expect(targets).toHaveLength(1);
    expect(targets[0]?.path).toBe(servicePath);
    expect(targets[0]?.line).toBe(6);
    expect(targets[0]?.kind).toBe("interface");
  });

  test("jumps from Controller method call to both ServiceImpl and Service interface", async () => {
    const content = FILES[controllerPath]!;
    const analysis = analyzeJavaSource(content);
    const lines = content.split("\n");
    const callLine = 14;
    const col = lines[callLine - 1]!.indexOf("createCodegenList") + 2;

    const resolved = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: controllerPath,
      analysis,
      lineContent: lines[callLine - 1]!,
      lineNumber: callLine,
      column: col,
      io,
    });
    expect(resolved?.targets.map((t) => `${t.kind}:${t.path}:${t.line}`)).toEqual([
      `implementation:${implPath}:14`,
      `interface:${servicePath}:6`,
    ]);

    const implOnly = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: controllerPath,
      analysis,
      lineContent: lines[callLine - 1]!,
      lineNumber: callLine,
      column: col,
      preferImplementation: true,
      io,
    });
    expect(implOnly?.targets).toHaveLength(1);
    expect(implOnly?.targets[0]?.path).toBe(implPath);
    expect(implOnly?.targets[0]?.line).toBe(14);
  });

  test("jumps from ServiceImpl mapper call to Mapper interface and MyBatis XML", async () => {
    const content = FILES[implPath]!;
    const analysis = analyzeJavaSource(content);
    const lines = content.split("\n");
    const callLine = 16;
    const col = lines[callLine - 1]!.indexOf("selectByTableName") + 2;

    const resolved = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: implPath,
      analysis,
      lineContent: lines[callLine - 1]!,
      lineNumber: callLine,
      column: col,
      io,
    });
    expect(resolved?.targets.map((t) => `${t.kind}:${t.path}:${t.line}`)).toEqual([
      `interface:${mapperPath}:7`,
      `mapper-xml:${mapperXmlPath}:3`,
    ]);
  });

  test("Cmd+Click on interface method declaration finds both Impl and Controller caller", async () => {
    const content = FILES[servicePath]!;
    const analysis = analyzeJavaSource(content);
    const lines = content.split("\n");
    const declLine = 6;
    const col = lines[declLine - 1]!.indexOf("createCodegenList") + 2;

    const resolved = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: servicePath,
      analysis,
      lineContent: lines[declLine - 1]!,
      lineNumber: declLine,
      column: col,
      io,
    });
    expect(resolved?.targets.map((t) => `${t.kind}:${t.path}:${t.line}`)).toEqual([
      `implementation:${implPath}:14`,
      `controller:${controllerPath}:14`,
    ]);
  });

  test("identifies external Spring/JDK symbols cleanly without misresolving", async () => {
    const content = FILES[implPath]!;
    const analysis = analyzeJavaSource(content);
    const lines = content.split("\n");
    // Line 5: import org.springframework.stereotype.Service;
    const importLine = lines[4]!;
    const resolvedImport = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: implPath,
      analysis,
      lineContent: importLine,
      lineNumber: 5,
      column: importLine.indexOf("Service") + 2,
      io,
    });
    expect(resolvedImport?.targets).toEqual([]);
    expect(resolvedImport?.externalSymbol?.fqcn).toBe("org.springframework.stereotype.Service");
    expect(resolvedImport?.externalSymbol?.isJdk).toBe(false);

    // Line 7: @Service annotation
    const annoLine = lines[6]!;
    const resolvedAnno = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: implPath,
      analysis,
      lineContent: annoLine,
      lineNumber: 7,
      column: 3,
      io,
    });
    expect(resolvedAnno?.targets).toEqual([]);
    expect(resolvedAnno?.externalSymbol?.fqcn).toBe("org.springframework.stereotype.Service");

    // Hover on @Service shows external dependency hint
    const hover = await resolveJavaHoverAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: implPath,
      analysis,
      lineContent: annoLine,
      lineNumber: 7,
      column: 3,
      io,
    });
    expect(hover?.markdown).toContain("org.springframework.stereotype.Service");
    expect(hover?.markdown).toContain("外部依赖");
  });

  test("resolves chained method calls, enum constants, super method (Cmd+U), and usages (Alt+F7)", async () => {
    const extraFiles: Record<string, string> = {
      ...FILES,
      "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/dal/dataobject/LoginLogDO.java": `package cn.iocoder.yudao.module.infra.dal.dataobject;

/**
 * 登录日志实体
 */
public class LoginLogDO {
    public Long getUserId() {
        return 1L;
    }
}
`,
      "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/enums/UserTypeEnum.java": `package cn.iocoder.yudao.module.infra.enums;

public enum UserTypeEnum {
    MEMBER(1),
    ADMIN(2);
}
`,
      "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/service/LoginLogReader.java": `package cn.iocoder.yudao.module.infra.service;

import cn.iocoder.yudao.module.infra.dal.dataobject.LoginLogDO;
import cn.iocoder.yudao.module.infra.enums.UserTypeEnum;

public class LoginLogReader {
    public LoginLogDO getLoginLog(Long id) {
        return null;
    }

    public Long read(Long id) {
        UserTypeEnum t = UserTypeEnum.ADMIN;
        return this.getLoginLog(id).getUserId();
    }
}
`,
    };
    const extraIo: JavaNavigationIo = {
      readFile: async (_repo, rel) => {
        const hit = extraFiles[rel];
        if (hit === undefined) throw new Error(`Not found: ${rel}`);
        return hit;
      },
      searchFiles: async (_repo, query) => {
        const q = query.toLowerCase();
        return Object.keys(extraFiles)
          .filter((p) => p.toLowerCase().includes(q))
          .map((path) => ({ path, isDir: false }));
      },
      searchContents: async (_repo, query) => {
        const q = query.toLowerCase();
        const out = [];
        for (const [path, content] of Object.entries(extraFiles)) {
          const ls = content.split("\n");
          for (let i = 0; i < ls.length; i++) {
            if (ls[i]!.toLowerCase().includes(q)) {
              out.push({ path, line: i + 1, preview: ls[i]!.trim() });
            }
          }
        }
        return out;
      },
    };

    const readerPath =
      "yudao-module-infra/src/main/java/cn/iocoder/yudao/module/infra/service/LoginLogReader.java";
    const readerSrc = extraFiles[readerPath]!;
    const readerAnalysis = analyzeJavaSource(readerSrc);
    const readerLines = readerSrc.split("\n");

    // 1) Chained call: this.getLoginLog(id).getUserId()
    const chainLine = readerLines[12]!; // line 13
    const chainRes = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: readerPath,
      analysis: readerAnalysis,
      lineContent: chainLine,
      lineNumber: 13,
      column: chainLine.indexOf("getUserId") + 2,
      io: extraIo,
    });
    expect(chainRes?.targets).toHaveLength(1);
    expect(chainRes?.targets[0]?.path).toContain("LoginLogDO.java");
    expect(chainRes?.targets[0]?.line).toBe(7);

    // 2) Enum constant: UserTypeEnum.ADMIN
    const enumLine = readerLines[11]!; // line 12
    const enumRes = await resolveJavaNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: readerPath,
      analysis: readerAnalysis,
      lineContent: enumLine,
      lineNumber: 12,
      column: enumLine.indexOf("ADMIN") + 2,
      io: extraIo,
    });
    expect(enumRes?.targets).toHaveLength(1);
    expect(enumRes?.targets[0]?.path).toContain("UserTypeEnum.java");
    expect(enumRes?.targets[0]?.line).toBe(5);

    // 3) Cmd+U: Go to Super Method from inside ServiceImpl method body
    const implAnalysis = analyzeJavaSource(FILES[implPath]!);
    const superRes = await resolveJavaSuperAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: implPath,
      analysis: implAnalysis,
      lineNumber: 15, // inside createCodegenList
      io,
    });
    expect(superRes?.targets).toHaveLength(1);
    expect(superRes?.targets[0]?.path).toBe(servicePath);
    expect(superRes?.targets[0]?.line).toBe(6);

    // 4) Alt+F7: Find Usages on interface method
    const serviceAnalysis = analyzeJavaSource(FILES[servicePath]!);
    const serviceLines = FILES[servicePath]!.split("\n");
    const usageRes = await resolveJavaUsagesAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: servicePath,
      analysis: serviceAnalysis,
      lineContent: serviceLines[5]!,
      lineNumber: 6,
      column: serviceLines[5]!.indexOf("createCodegenList") + 2,
      io,
    });
    expect(usageRes?.targets.some((t) => t.path === controllerPath && t.line === 14)).toBe(true);
  });
});
