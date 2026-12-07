import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';

export function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">MCWZH</span>
          <span className="brand-title">语言更新工作台</span>
          <span className="chip">里程碑 2</span>
        </div>
        <nav className="nav">
          <NavLink to="/" end>
            总览
          </NavLink>
          <NavLink to="/glossary">术语表</NavLink>
          <NavLink to="/safe-words">安全词</NavLink>
          <NavLink to="/settings">设置</NavLink>
        </nav>
      </header>
      <main className="container">{children}</main>
      <footer className="footer">
        <span>只监听 127.0.0.1，数据留在本机。</span>
        <span>写回 / 打包必须显式确认；Key 只写不读。</span>
      </footer>
    </div>
  );
}
