/** One request per socket. A disconnect is terminal; actions are never retried. */
export function requestSocket(socket, request, timeoutMs = 180_000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let bytes = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      socket.destroy();
      error ? reject(error) : resolve(result);
    };
    const onError = (error) => finish(error);
    const onEnd = () => finish(new Error("浏览器连接在返回结果前断开；操作可能已执行，请先检查页面状态"));
    const onData = (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8 * 1024 * 1024) return finish(new Error("浏览器响应超过 8 MiB，请缩小提取范围或将结果保存为文件"));
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, end));
        if (!reply || reply.id !== request.id || typeof reply.ok !== "boolean") throw new Error("浏览器返回了无效的 RPC 响应");
        if (reply.ok) finish(null, reply.result);
        else finish(new Error(reply.error || "浏览器命令失败"));
      } catch (error) { finish(error); }
    };
    const timer = setTimeout(() => finish(new Error("浏览器命令超时；操作可能仍在执行，请检查状态后再操作")), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
    try { socket.write(`${JSON.stringify(request)}\n`); }
    catch (error) { finish(error); }
  });
}
