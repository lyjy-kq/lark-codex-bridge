/**
 * 托盘日志查看器 React 组件。
 *
 * 功能：展示 bridge 实时日志，提供启动/停止、打开日志目录、打开控制台、
 * 初始化终端、日志筛选、清空和自动滚动等最小化操作。
 */

import {
  ExternalLink,
  FolderOpen,
  Play,
  Power,
  Radio,
  ScrollText,
  Search,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type RefObject,
  type ReactNode,
} from 'react';

/** 日志级别筛选选项。 */
type LevelFilter = 'all' | TrayLogEntry['level'];

/** 图标组件类型，用于统一工具栏按钮的图标渲染。 */
type IconComponent = ComponentType<{ size?: number | string }>;

/** 日志列表最多保留的条目数，防止长期运行后内存膨胀。 */
const MAX_LOG_ENTRIES = 2000;

/**
 * 应用根组件。
 *
 * @returns {ReactNode} 日志查看器整体界面。
 */
export function App() {
  /** 当前展示的日志列表。 */
  const [logs, setLogs] = useState<TrayLogEntry[]>([]);
  /** 搜索关键字。 */
  const [query, setQuery] = useState('');
  /** 当前级别筛选。 */
  const [filter, setFilter] = useState<LevelFilter>('all');
  /** 是否跟随新日志自动滚动到底部。 */
  const [autoScroll, setAutoScroll] = useState(true);
  /** 当前主视图：日志或内嵌网页端。 */
  const [view, setView] = useState<'logs' | 'console'>('logs');
  /** 内嵌网页端地址（带 token）。 */
  const [consoleUrl, setConsoleUrl] = useState<string | null>(null);
  /** bridge 运行状态。 */
  const [state, setState] = useState<TrayState>({
    running: false,
    consoleUrl: null,
    logsDir: '',
    version: '',
    autostart: false,
  });
  /** 日志列表 DOM 引用，用于滚动到底部。 */
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const offLog = window.trayApi.onLog((entry) => {
      setLogs((prev) => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), entry]);
    });
    const offState = window.trayApi.onState((nextState) => {
      setState(nextState);
      if (nextState.consoleUrl) setConsoleUrl(nextState.consoleUrl);
    });
    const offClear = window.trayApi.onClear(() => {
      setLogs([]);
    });
    const offConsole = window.trayApi.onConsoleUrl((url) => {
      setConsoleUrl(url);
      setView('console');
    });
    void window.trayApi.getState().then((nextState) => {
      setState(nextState);
      if (nextState.consoleUrl) setConsoleUrl(nextState.consoleUrl);
    }).catch(() => {});

    return () => {
      offLog();
      offState();
      offClear();
      offConsole();
    };
  }, []);

  /** 根据搜索词和级别筛选后的可见日志。 */
  const visibleLogs = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return logs
      .filter((entry) => {
        const levelMatched = filter === 'all' || entry.level === filter;
        const text = `${entry.event} ${entry.message}`.toLowerCase();
        return levelMatched && (!keyword || text.includes(keyword));
      })
      .slice(-1000);
  }, [filter, logs, query]);

  useEffect(() => {
    const list = listRef.current;
    if (list && autoScroll) {
      list.scrollTop = list.scrollHeight;
    }
  }, [autoScroll, visibleLogs]);

  /**
   * 切换 bridge 的启动/停止状态。
   */
  function toggleBridge() {
    if (state.running) {
      void window.trayApi.stop();
    } else {
      void window.trayApi.start();
    }
  }

  /**
   * 切换开机自启状态。
   */
  function toggleAutoLaunch() {
    void window.trayApi.setAutoLaunch(!state.autostart);
  }

  /**
   * 处理日志区域滚动，用户向上查看时关闭自动滚动。
   */
  function handleLogScroll() {
    const list = listRef.current;
    if (!list) return;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    setAutoScroll(nearBottom);
  }

  return (
    <div className="app-shell">
      <TitleBar version={state.version} />
      <Toolbar
        running={state.running}
        autostart={state.autostart}
        view={view}
        query={query}
        filter={filter}
        autoScroll={autoScroll}
        onQueryChange={setQuery}
        onFilterChange={setFilter}
        onToggleAutoScroll={() => setAutoScroll((value) => !value)}
        onToggleBridge={toggleBridge}
        onToggleAutoLaunch={toggleAutoLaunch}
        onShowLogs={() => setView('logs')}
        onShowConsole={() => {
          if (consoleUrl) setView('console');
          void window.trayApi.openConsole();
        }}
      />
      {view === 'logs' ? (
        <LogList
          entries={visibleLogs}
          listRef={listRef}
          onScroll={handleLogScroll}
        />
      ) : (
        <div className="console-view">
          {consoleUrl ? (
            <iframe
              className="console-frame"
              src={consoleUrl}
              title="Lark Channel Bridge 网页端"
            />
          ) : (
            <div className="log-empty">
              <div className="log-empty-mark">
                <ExternalLink size={22} />
              </div>
              <p>点击「网页端」启动控制台</p>
            </div>
          )}
        </div>
      )}
      <StatusBar
        running={state.running}
        logsDir={state.logsDir}
        shownCount={visibleLogs.length}
        totalCount={logs.length}
      />
    </div>
  );
}

/**
 * 窗口标题栏组件。
 *
 * @param {{ version: string }} props 当前应用版本。
 * @returns {ReactNode} 可拖拽的标题栏。
 */
function TitleBar({ version }: { version: string }) {
  return (
    <header className="titlebar">
      <div className="titlebar-brand">
        <Radio size={16} />
        <span>Lark Channel Bridge</span>
      </div>
      <div className="titlebar-spacer" />
      <span className="titlebar-version">v{version}</span>
      <button
        type="button"
        className="titlebar-button"
        title="隐藏"
        onClick={() => void window.trayApi.hide()}
      >
        <X size={18} />
      </button>
    </header>
  );
}

/**
 * 顶部工具栏组件。
 *
 * @param {object} props 运行状态、筛选状态和操作回调。
 * @returns {ReactNode} 工具栏区域。
 */
function Toolbar({
  running,
  autostart,
  view,
  query,
  filter,
  autoScroll,
  onQueryChange,
  onFilterChange,
  onToggleAutoScroll,
  onToggleBridge,
  onToggleAutoLaunch,
  onShowLogs,
  onShowConsole,
}: {
  running: boolean;
  autostart: boolean;
  view: 'logs' | 'console';
  query: string;
  filter: LevelFilter;
  autoScroll: boolean;
  onQueryChange: (value: string) => void;
  onFilterChange: (value: LevelFilter) => void;
  onToggleAutoScroll: () => void;
  onToggleBridge: () => void;
  onToggleAutoLaunch: () => void;
  onShowLogs: () => void;
  onShowConsole: () => void;
}) {
  return (
    <div className="toolbar">
      <div className="toolbar-actions">
        <ToolbarButton
          icon={running ? Square : Play}
          label={running ? '停止' : '启动'}
          tone={running ? 'danger' : 'primary'}
          onClick={onToggleBridge}
        />
        <ToolbarButton
          icon={FolderOpen}
          label="日志目录"
          onClick={() => void window.trayApi.openLogs()}
        />
        <ToolbarButton
          icon={ExternalLink}
          label="网页端"
          tone={view === 'console' ? 'primary' : 'default'}
          onClick={onShowConsole}
        />
        <ToolbarButton
          icon={ScrollText}
          label="日志"
          tone={view === 'logs' ? 'primary' : 'default'}
          onClick={onShowLogs}
        />
        <ToolbarButton
          icon={Terminal}
          label="初始化"
          onClick={() => void window.trayApi.openInit()}
        />
        <ToolbarButton
          icon={Trash2}
          label="清空"
          onClick={() => void window.trayApi.clearLogs()}
        />
        <ToolbarButton
          icon={Power}
          label="开机自启"
          tone={autostart ? 'primary' : 'default'}
          onClick={onToggleAutoLaunch}
        />
      </div>

      {view === 'logs' && (
      <div className="filter-group">
        <div className="search-box">
          <Search size={14} />
          <input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="筛选日志"
            aria-label="筛选日志"
          />
        </div>
        <LevelFilterTabs value={filter} onChange={onFilterChange} />
        <button
          type="button"
          className={autoScroll ? 'autoscroll-button active' : 'autoscroll-button'}
          onClick={onToggleAutoScroll}
          title="自动滚动"
        >
          <Radio size={14} />
          自动滚动
        </button>
      </div>
      )}
    </div>
  );
}

/**
 * 单个工具栏按钮组件。
 *
 * @param {object} props 图标、文案、样式和点击回调。
 * @returns {ReactNode} 工具栏按钮。
 */
function ToolbarButton({
  icon: Icon,
  label,
  tone = 'default',
  disabled = false,
  onClick,
}: {
  icon: IconComponent;
  label: string;
  tone?: 'default' | 'primary' | 'danger';
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`toolbar-button ${tone}`}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={15} />
      <span>{label}</span>
    </button>
  );
}

/**
 * 日志级别筛选标签组件。
 *
 * @param {object} props 当前筛选值和变更回调。
 * @returns {ReactNode} 级别标签组。
 */
function LevelFilterTabs({
  value,
  onChange,
}: {
  value: LevelFilter;
  onChange: (value: LevelFilter) => void;
}) {
  const options: Array<{ value: LevelFilter; label: string }> = [
    { value: 'all', label: '全部' },
    { value: 'info', label: '信息' },
    { value: 'warn', label: '警告' },
    { value: 'error', label: '错误' },
    { value: 'system', label: '系统' },
  ];
  return (
    <div className="level-tabs">
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={value === option.value ? 'level-tab active' : 'level-tab'}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * 日志列表组件。
 *
 * @param {object} props 日志条目、DOM 引用和滚动回调。
 * @returns {ReactNode} 日志滚动区域。
 */
function LogList({
  entries,
  listRef,
  onScroll,
}: {
  entries: TrayLogEntry[];
  listRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
}) {
  if (entries.length === 0) {
    return (
      <div className="log-empty">
        <div className="log-empty-mark">
          <Radio size={22} />
        </div>
        <p>暂无日志</p>
      </div>
    );
  }

  return (
    <div className="log-list" ref={listRef} onScroll={onScroll}>
      {entries.map((entry) => (
        <LogRow key={entry.id} entry={entry} />
      ))}
    </div>
  );
}

/**
 * 单条日志行组件。
 *
 * @param {{ entry: TrayLogEntry }} props 日志条目。
 * @returns {ReactNode} 日志行。
 */
function LogRow({ entry }: { entry: TrayLogEntry }) {
  return (
    <div className={`log-row ${entry.level}`}>
      <span className="log-time">{formatTime(entry.ts)}</span>
      <span className={`log-level ${entry.level}`}>{entry.level}</span>
      <span className="log-event" title={entry.event}>
        {entry.event}
      </span>
      <span className="log-message">{entry.message}</span>
    </div>
  );
}

/**
 * 状态栏组件。
 *
 * @param {object} props 运行状态、日志目录和条目统计。
 * @returns {ReactNode} 底部状态栏。
 */
function StatusBar({
  running,
  logsDir,
  shownCount,
  totalCount,
}: {
  running: boolean;
  logsDir: string;
  shownCount: number;
  totalCount: number;
}) {
  return (
    <footer className="statusbar">
      <div className={`status-dot ${running ? 'online' : 'offline'}`} />
      <span>{running ? '运行中' : '已停止'}</span>
      <span className="statusbar-separator">·</span>
      <span className="statusbar-muted">
        显示 {shownCount} / 共 {totalCount}
      </span>
      <span className="statusbar-separator">·</span>
      <span className="statusbar-path" title={logsDir}>
        {logsDir}
      </span>
    </footer>
  );
}

/**
 * 格式化日志时间。
 *
 * @param {string} value ISO 时间或可解析时间字符串。
 * @returns {string} 本地时间文本。
 */
function formatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
