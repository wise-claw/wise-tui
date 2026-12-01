import { describe, expect, test } from "bun:test";
import {
  analyzeJavaSource,
  findJavaEnclosingContext,
  findJavaMemberLineInSource,
  findJavaMethodCallAtPosition,
  findJavaMethodDeclAtPosition,
  findJavaMethodLineInSource,
  findJavaNavigableSpanAtPosition,
  findJavaTypeLineInSource,
  findMyBatisXmlStatementLine,
} from "./javaCodeAnalysis";

const CODEGEN_SERVICE_JAVA = `package cn.iocoder.yudao.module.infra.service.codegen;

import cn.iocoder.yudao.module.infra.controller.admin.codegen.vo.CodegenCreateListReqVO;
import cn.iocoder.yudao.module.infra.controller.admin.codegen.vo.CodegenUpdateReqVO;
import java.util.List;

/**
 * 代码生成 Service 接口
 *
 * @author 芋道源码
 */
public interface CodegenService {

    /**
     * 基于数据库的表结构，创建代码生成器的表定义
     *
     * @param author 作者
     * @param reqVO 表信息
     * @return 创建的表定义的编号数组
     */
    List<Long> createCodegenList(String author, CodegenCreateListReqVO reqVO);

    /**
     * 更新数据库的表和字段定义
     *
     * @param updateReqVO 更新信息
     */
    void updateCodegen(CodegenUpdateReqVO updateReqVO);
}
`;

const CODEGEN_CONTROLLER_JAVA = `package cn.iocoder.yudao.module.infra.controller.admin.codegen;

import cn.iocoder.yudao.module.infra.service.codegen.CodegenService;
import cn.iocoder.yudao.module.infra.dal.mysql.codegen.CodegenTableMapper;
import jakarta.annotation.Resource;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/infra/codegen")
public class CodegenController {

    @Resource
    private CodegenService codegenService;

    @Resource
    private CodegenTableMapper codegenTableMapper;

    @PostMapping("/create-list")
    public List<Long> createCodegenList(@Valid @RequestBody CodegenCreateListReqVO reqVO) {
        String author = getLoginUserNickname();
        return codegenService.createCodegenList(author, reqVO);
    }

    private String getLoginUserNickname() {
        return "admin";
    }
}
`;

const CODEGEN_SERVICE_IMPL_JAVA = `package cn.iocoder.yudao.module.infra.service.codegen;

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
        if (reqVO == null) {
            throw new IllegalArgumentException("empty");
        }
    }
}
`;

describe("analyzeJavaSource", () => {
  test("parses interface declaration, methods, parameters, and Javadoc @param highlights", () => {
    const analysis = analyzeJavaSource(CODEGEN_SERVICE_JAVA);

    expect(analysis.packageName).toBe("cn.iocoder.yudao.module.infra.service.codegen");
    expect(analysis.importBySimpleName.get("CodegenCreateListReqVO")).toBe(
      "cn.iocoder.yudao.module.infra.controller.admin.codegen.vo.CodegenCreateListReqVO",
    );

    expect(analysis.types).toHaveLength(1);
    expect(analysis.types[0]?.kind).toBe("interface");
    expect(analysis.types[0]?.role).toBe("service");
    expect(analysis.types[0]?.name).toBe("CodegenService");

    expect(analysis.methods.map((m) => m.name)).toEqual(["createCodegenList", "updateCodegen"]);
    expect(analysis.methods[0]?.parameters.map((p) => `${p.typeName} ${p.name}`)).toEqual([
      "String author",
      "CodegenCreateListReqVO reqVO",
    ]);

    const interfaceDeclHighlights = analysis.highlights.filter((h) => h.kind === "interface-decl");
    expect(interfaceDeclHighlights).toHaveLength(1);
    expect(interfaceDeclHighlights[0]?.range.startLineNumber).toBe(12);

    const methodDeclHighlights = analysis.highlights.filter((h) => h.kind === "method-decl");
    expect(methodDeclHighlights).toHaveLength(2);

    // 参数高亮包含方法签名参数（author, reqVO, updateReqVO）和 Javadoc @param（author, reqVO, updateReqVO）
    const paramHighlights = analysis.highlights.filter((h) => h.kind === "parameter");
    expect(paramHighlights.length).toBeGreaterThanOrEqual(6);

    const typeRefHighlights = analysis.highlights.filter((h) => h.kind === "type-ref");
    expect(typeRefHighlights.length).toBeGreaterThanOrEqual(4);
  });

  test("resolves controller field types and method calls to service interface", () => {
    const analysis = analyzeJavaSource(CODEGEN_CONTROLLER_JAVA);

    expect(analysis.types[0]?.role).toBe("controller");
    expect(analysis.fields.map((f) => `${f.typeName}:${f.name}`)).toEqual([
      "CodegenService:codegenService",
      "CodegenTableMapper:codegenTableMapper",
    ]);

    const serviceCall = analysis.methodCalls.find(
      (c) => c.receiverName === "codegenService" && c.methodName === "createCodegenList",
    );
    expect(serviceCall).toBeDefined();
    expect(serviceCall?.receiverTypeName).toBe("CodegenService");

    const localCall = analysis.methodCalls.find((c) => c.methodName === "getLoginUserNickname");
    expect(localCall).toBeDefined();
    expect(localCall?.receiverName).toBeNull();
    expect(localCall?.receiverTypeName).toBe("CodegenController");

    // 命中测试
    const hitCall = findJavaMethodCallAtPosition(
      analysis,
      serviceCall!.nameRange.startLineNumber,
      serviceCall!.nameRange.startColumn + 2,
    );
    expect(hitCall?.methodName).toBe("createCodegenList");
  });

  test("parses service impl, @Override, implements list, parameter references, and mapper calls", () => {
    const analysis = analyzeJavaSource(CODEGEN_SERVICE_IMPL_JAVA);

    expect(analysis.types[0]?.kind).toBe("class");
    expect(analysis.types[0]?.role).toBe("service-impl");
    expect(analysis.types[0]?.implementsTypes).toEqual(["CodegenService"]);

    const createMethod = analysis.methods.find((m) => m.name === "createCodegenList");
    expect(createMethod?.isOverride).toBe(true);

    const mapperCall = analysis.methodCalls.find((c) => c.methodName === "selectByTableName");
    expect(mapperCall?.receiverName).toBe("codegenTableMapper");
    expect(mapperCall?.receiverTypeName).toBe("CodegenTableMapper");

    // 方法体内引用参数 author / reqVO 也应被标记为 parameter 高亮
    const paramLines = analysis.highlights
      .filter((h) => h.kind === "parameter")
      .map((h) => h.range.startLineNumber);
    expect(paramLines).toContain(15); // validateTable(reqVO)
    expect(paramLines).toContain(16); // selectByTableName(author)

    const declHit = findJavaMethodDeclAtPosition(
      analysis,
      createMethod!.nameRange.startLineNumber,
      createMethod!.nameRange.startColumn,
    );
    expect(declHit?.name).toBe("createCodegenList");
  });

  test("locates method and type lines in target Java and MyBatis XML sources", () => {
    expect(findJavaMethodLineInSource(CODEGEN_SERVICE_IMPL_JAVA, "createCodegenList", 2)).toBe(14);
    expect(findJavaTypeLineInSource(CODEGEN_SERVICE_JAVA, "CodegenService")).toBe(12);

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<mapper namespace="cn.iocoder.yudao.module.infra.dal.mysql.codegen.CodegenTableMapper">
  <select id="selectByTableName" resultType="CodegenTableDO">
    SELECT * FROM infra_codegen_table WHERE table_name = #{tableName}
  </select>
</mapper>`;
    expect(findMyBatisXmlStatementLine(xml, "selectByTableName")).toBe(3);
  });

  test("extracts Javadoc, return types, chained calls, method refs, enum constants, and enclosing context", () => {
    const src = `package cn.demo.sys;

import static cn.demo.sys.DemoConstants.DEFAULT_ID;
import org.springframework.stereotype.Service;

/**
 * 登录日志服务实现
 * @author demo
 */
@Service
public class LoginLogFacade {
    private LoginLogService loginLogService;

    /**
     * 读取用户编号
     */
    public Long readUserId(Long id) {
        var req = new LoginLogReq();
        Long uid = loginLogService.getLoginLog(id).getUserId();
        Runnable r = loginLogService::flush;
        Integer kind = UserTypeEnum.ADMIN.getCode();
        return uid != null ? uid : DEFAULT_ID;
    }
}
`;
    const analysis = analyzeJavaSource(src);
    expect(analysis.types[0]?.javadoc).toBe("登录日志服务实现");
    expect(analysis.methods[0]?.javadoc).toBe("读取用户编号");
    expect(analysis.methods[0]?.returnTypeName).toBe("Long");
    expect(analysis.methods[0]?.bodyEndLineNumber).toBe(23);
    expect(analysis.staticImports).toHaveLength(1);
    expect(analysis.staticImports[0]?.memberName).toBe("DEFAULT_ID");
    expect(analysis.localVars.find((v) => v.name === "req")?.typeName).toBe("LoginLogReq");

    // Chained call: loginLogService.getLoginLog(id).getUserId()
    const chained = analysis.methodCalls.find((c) => c.methodName === "getUserId");
    expect(chained?.chainedReceiverCall).toEqual({
      baseReceiverName: "loginLogService",
      baseReceiverTypeName: "LoginLogService",
      baseMethodName: "getLoginLog",
    });

    // Method reference: loginLogService::flush
    const methodRef = analysis.methodCalls.find((c) => c.methodName === "flush");
    expect(methodRef?.isMethodRef).toBe(true);
    expect(methodRef?.receiverTypeName).toBe("LoginLogService");

    // Member access: UserTypeEnum.ADMIN
    const enumAccess = analysis.memberAccesses.find((m) => m.memberName === "ADMIN");
    expect(enumAccess?.receiverTypeName).toBe("UserTypeEnum");

    // Enclosing context for breadcrumb bar
    const ctx = findJavaEnclosingContext(analysis, 19);
    expect(ctx.enclosingType?.name).toBe("LoginLogFacade");
    expect(ctx.enclosingMethod?.name).toBe("readUserId");

    // Navigable span for Cmd+Hover (method call vs keyword)
    const lines = src.split("\n");
    const callLine = lines[18]!; // line 19
    const callSpan = findJavaNavigableSpanAtPosition(
      analysis,
      callLine,
      19,
      callLine.indexOf("getUserId") + 2,
    );
    expect(callSpan?.kind).toBe("method-call");
    expect(callSpan?.label).toBe("getUserId");

    const kwLine = lines[21]!; // return ...
    const kwSpan = findJavaNavigableSpanAtPosition(analysis, kwLine, 22, kwLine.indexOf("return") + 2);
    expect(kwSpan).toBeNull();

    // Enum constant line lookup
    const enumSrc = `package cn.demo.sys;
public enum UserTypeEnum {
    MEMBER(1),
    ADMIN(2);
    private final int code;
}`;
    expect(findJavaMemberLineInSource(enumSrc, "ADMIN")).toBe(4);
  });
});
