import { useState, useEffect, useRef, useCallback } from 'react';
import './index.css';

const API_BASE = '';  // Use relative URLs — works with Vite proxy in dev and express.static in prod

async function fetchJson(url, signal) {
  const res = await fetch(url, signal ? { signal } : undefined);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

export default function App() {
  const [repos, setRepos] = useState([]);
  const [activeRepo, setActiveRepo] = useState(null);
  const [sidebarMode, setSidebarMode] = useState('tree'); // 'tree' | 'symbols' | 'search'

  // Tree state
  const [tree, setTree] = useState([]);
  const [treePath, setTreePath] = useState([]); // [{ name, treeId }]
  const [isLoadingTree, setIsLoadingTree] = useState(false);
  const [activeBlob, setActiveBlob] = useState(null); // { id, name, path, content, size, is_binary }

  // Search & Symbols state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [symbolResults, setSymbolResults] = useState([]);
  const [isSearching, setIsSearching] = useState(false);
  const [symbolTypeFilter, setSymbolTypeFilter] = useState('');

  // Graph & Symbols state
  const [graphData, setGraphData] = useState(null);
  const [fileSymbols, setFileSymbols] = useState([]);
  const [symbolsError, setSymbolsError] = useState(null);
  const [graphError, setGraphError] = useState(null);
  const [activeTab, setActiveTab] = useState('code'); // 'code' | 'graph' | 'symbols'
  const [highlightLine, setHighlightLine] = useState(null);

  // Settings & Status
  const [embedModel, setEmbedModel] = useState('snowflake-arctic-embed2');
  const [error, setError] = useState(null);

  const treeAbortRef = useRef(null);
  const blobAbortRef = useRef(null);
  const symbolsAbortRef = useRef(null);
  const graphAbortRef = useRef(null);

  useEffect(() => {
    return () => {
      treeAbortRef.current?.abort();
      blobAbortRef.current?.abort();
      symbolsAbortRef.current?.abort();
      graphAbortRef.current?.abort();
    };
  }, []);

  const clearSearchResults = useCallback(() => {
    setSearchResults([]);
    setSymbolResults([]);
  }, []);

  const selectRepository = useCallback((nextRepo) => {
    treeAbortRef.current?.abort();
    blobAbortRef.current?.abort();
    symbolsAbortRef.current?.abort();
    graphAbortRef.current?.abort();
    setActiveBlob(null);
    setFileSymbols([]);
    setGraphData(null);
    setSymbolsError(null);
    setGraphError(null);
    clearSearchResults();
    setIsSearching(false);
    setHighlightLine(null);
    setTree([]);
    setTreePath([]);
    setIsLoadingTree(Boolean(nextRepo));
    setActiveRepo(nextRepo);
  }, [clearSearchResults]);

  // Initial load: config + repositories
  useEffect(() => {
    const controller = new AbortController();

    fetchJson(`${API_BASE}/api/config`, controller.signal)
      .then(d => {
        if (controller.signal.aborted) return;
        if (d.ai?.embedModel) setEmbedModel(d.ai.embedModel);
      })
      .catch(err => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        console.warn('Config fetch error:', err);
      });

    fetchJson(`${API_BASE}/api/repos`, controller.signal)
      .then(d => {
        if (controller.signal.aborted) return;
        const list = Array.isArray(d) ? d : [];
        setRepos(list);
        if (list.length > 0) {
          selectRepository(list[0]);
        }
      })
      .catch(err => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setError(`Failed to load repositories: ${err.message}`);
      });

    return () => controller.abort();
  }, [selectRepository]);

  // Load root tree when activeRepo changes
  useEffect(() => {
    treeAbortRef.current?.abort();
    blobAbortRef.current?.abort();
    symbolsAbortRef.current?.abort();
    graphAbortRef.current?.abort();

    if (!activeRepo) {
      return undefined;
    }

    const controller = new AbortController();
    treeAbortRef.current = controller;

    fetchJson(`${API_BASE}/api/repos/${encodeURIComponent(activeRepo.id)}/tree`, controller.signal)
      .then(d => {
        if (controller.signal.aborted) return;
        setTree(Array.isArray(d) ? d : []);
      })
      .catch(err => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setError(`Failed to load tree: ${err.message}`);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingTree(false);
        }
      });

    return () => controller.abort();
  }, [activeRepo]);

  const navigateIntoSubtree = async (folderName, treeId) => {
    if (!activeRepo || !treeId) return;
    treeAbortRef.current?.abort();
    const controller = new AbortController();
    treeAbortRef.current = controller;
    setIsLoadingTree(true);
    try {
      const entries = await fetchJson(
        `${API_BASE}/api/repos/${encodeURIComponent(activeRepo.id)}/tree/${encodeURIComponent(treeId)}`,
        controller.signal
      );
      if (controller.signal.aborted) return;
      setTree(Array.isArray(entries) ? entries : []);
      setTreePath(prev => {
        if (prev.some(p => p.treeId === treeId)) return prev;
        return [...prev, { name: folderName, treeId }];
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      setError(`Failed to load directory '${folderName}': ${err.message}`);
    } finally {
      if (!controller.signal.aborted) {
        setIsLoadingTree(false);
      }
    }
  };

  const navigateUpTree = async (targetDepth = null) => {
    if (!activeRepo) return;
    const nextPath = targetDepth !== null
      ? treePath.slice(0, targetDepth)
      : treePath.slice(0, -1);
    treeAbortRef.current?.abort();
    const controller = new AbortController();
    treeAbortRef.current = controller;
    setIsLoadingTree(true);
    try {
      const repoSeg = encodeURIComponent(activeRepo.id);
      const endpoint = nextPath.length === 0
        ? `${API_BASE}/api/repos/${repoSeg}/tree`
        : `${API_BASE}/api/repos/${repoSeg}/tree/${encodeURIComponent(nextPath[nextPath.length - 1].treeId)}`;
      const entries = await fetchJson(endpoint, controller.signal);
      if (controller.signal.aborted) return;
      setTree(Array.isArray(entries) ? entries : []);
      setTreePath(nextPath);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      setError(`Failed to navigate directory: ${err.message}`);
    } finally {
      if (!controller.signal.aborted) {
        setIsLoadingTree(false);
      }
    }
  };

  const fetchBlobSymbols = (blobId, effectiveRepoId, filePath) => {
    symbolsAbortRef.current?.abort();
    const controller = new AbortController();
    symbolsAbortRef.current = controller;
    setSymbolsError(null);
    const encodedBlobId = encodeURIComponent(blobId);
    const qsParams = new URLSearchParams();
    if (effectiveRepoId) qsParams.set('repo', String(effectiveRepoId));
    if (filePath) qsParams.set('path', String(filePath));
    const qs = qsParams.toString() ? `?${qsParams.toString()}` : '';
    fetchJson(`${API_BASE}/api/blobs/${encodedBlobId}/symbols${qs}`, controller.signal)
      .then(syms => {
        if (controller.signal.aborted) return;
        setFileSymbols(Array.isArray(syms) ? syms : []);
        setSymbolsError(null);
      })
      .catch(err => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setFileSymbols([]);
        setSymbolsError(err?.message || 'Failed to load symbols');
      });
  };

  const fetchBlobGraph = (effectiveRepoId, resolvedPath) => {
    graphAbortRef.current?.abort();
    if (!effectiveRepoId || !resolvedPath) {
      setGraphData(null);
      setGraphError(null);
      return;
    }
    const controller = new AbortController();
    graphAbortRef.current = controller;
    setGraphError(null);
    const pathParam = encodeURIComponent(resolvedPath);
    const repoParam = encodeURIComponent(effectiveRepoId);
    fetchJson(`${API_BASE}/api/graph?file=${pathParam}&repo=${repoParam}`, controller.signal)
      .then(g => {
        if (controller.signal.aborted) return;
        if (g && Array.isArray(g.imports) && Array.isArray(g.dependents)) {
          setGraphData(g);
          setGraphError(null);
        } else {
          setGraphData(null);
          setGraphError('Invalid graph response');
        }
      })
      .catch(err => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setGraphData(null);
        setGraphError(err?.message || 'Failed to load dependency graph');
      });
  };

  // Load blob content and related graph/symbols
  const loadBlob = async (blobId, fileName, filePath, targetRepoId = null) => {
    blobAbortRef.current?.abort();
    symbolsAbortRef.current?.abort();
    graphAbortRef.current?.abort();
    const controller = new AbortController();
    blobAbortRef.current = controller;
    const encodedBlobId = encodeURIComponent(blobId);
    const effectiveRepoId = targetRepoId || activeRepo?.id || null;
    const qsParams = new URLSearchParams();
    if (effectiveRepoId) qsParams.set('repo', String(effectiveRepoId));
    if (filePath) qsParams.set('path', String(filePath));
    const qs = qsParams.toString() ? `?${qsParams.toString()}` : '';

    setHighlightLine(null);
    setFileSymbols([]);
    setGraphData(null);
    setSymbolsError(null);
    setGraphError(null);

    try {
      const data = await fetchJson(`${API_BASE}/api/blobs/${encodedBlobId}${qs}`, controller.signal);
      if (controller.signal.aborted) return false;
      const resolvedPath = filePath || data.file_path || '';
      setActiveBlob({
        id: data.id,
        name: fileName || data.file_name || data.id,
        path: resolvedPath,
        repoId: effectiveRepoId,
        content: data.content || '',
        size: data.size,
        is_binary: data.is_binary,
        content_source: data.content_source || 'inline',
        content_drifted: Boolean(data.content_drifted)
      });

      fetchBlobSymbols(blobId, effectiveRepoId, resolvedPath);
      fetchBlobGraph(effectiveRepoId, resolvedPath);
      return true;
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return false;
      setError(`Failed to load blob: ${err.message}`);
      return false;
    }
  };

  // Debounced search for symbols & hybrid vector search
  useEffect(() => {
    if (!searchQuery.trim()) {
      return undefined;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      if (controller.signal.aborted) return;
      if (sidebarMode !== 'symbols' && sidebarMode !== 'search') {
        setIsSearching(false);
        return;
      }
      setIsSearching(true);
      const repoParam = activeRepo ? `&repo=${encodeURIComponent(activeRepo.id)}` : '';
      const encodedQ = encodeURIComponent(searchQuery.trim());

      try {
        if (sidebarMode === 'symbols') {
          const typeParam = symbolTypeFilter ? `&type=${encodeURIComponent(symbolTypeFilter)}` : '';
          const data = await fetchJson(
            `${API_BASE}/api/symbols?q=${encodedQ}${repoParam}${typeParam}&limit=25`,
            controller.signal
          );
          if (controller.signal.aborted) return;
          setSymbolResults(Array.isArray(data) ? data : []);
        } else if (sidebarMode === 'search') {
          const data = await fetchJson(
            `${API_BASE}/api/search?q=${encodedQ}${repoParam}&limit=20`,
            controller.signal
          );
          if (controller.signal.aborted) return;
          setSearchResults(Array.isArray(data) ? data : []);
        }
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setError(`Search error: ${err.message}`);
      } finally {
        if (!controller.signal.aborted) {
          setIsSearching(false);
        }
      }
    }, 280);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, sidebarMode, symbolTypeFilter, activeRepo]);

  const handleSymbolClick = async (sym) => {
    if (sym.blob_id) {
      const ok = await loadBlob(sym.blob_id, sym.file_path?.split('/').pop(), sym.file_path, sym.repository_id);
      if (ok) {
        setHighlightLine(sym.start_line);
        setActiveTab('code');
      }
    }
  };

  const handleSearchResultClick = async (item) => {
    if (item.id) {
      const ok = await loadBlob(item.id, item.file_name, item.file_path, item.repository_id);
      if (ok) {
        setHighlightLine(null);
        setActiveTab('code');
      }
    }
  };

  return (
    <div className="dbos-layout">
      {error && (
        <div className="error-banner" onClick={() => setError(null)}>
          ⚠️ {error} <span className="close-btn">×</span>
        </div>
      )}

      {/* Top Application Header */}
      <header className="app-header">
        <div className="header-branding">
          <div className="brand-logo">⚡</div>
          <div className="brand-title">
            <span className="brand-name">krusch-git</span>
            <span className="brand-tag">Tier 2 Exploration</span>
          </div>
        </div>

        <div className="header-meta">
          <div className="meta-pill">
            <span className="pill-dot active"></span>
            <span>pgvector 1024-dim</span>
          </div>
          <div className="meta-pill">
            <span className="pill-label">Model:</span>
            <span className="pill-val">{embedModel}</span>
          </div>
          <div className="repo-selector-container">
            <label htmlFor="repo-select" className="repo-label">Repo:</label>
            <select 
              id="repo-select"
              value={activeRepo ? activeRepo.id : ''} 
              onChange={(e) => {
                const found = repos.find(r => r.id === parseInt(e.target.value, 10));
                selectRepository(found || null);
              }}
              className="repo-dropdown"
            >
              {repos.map(r => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
          </div>
        </div>
      </header>

      <div className="app-body">
        {/* Left Sidebar */}
        <aside className="sidebar">
          {/* Mode Switcher */}
          <div className="mode-tabs">
            <button 
              className={`mode-tab ${sidebarMode === 'tree' ? 'active' : ''}`}
              onClick={() => {
                if (sidebarMode === 'tree') return;
                clearSearchResults();
                setIsSearching(false);
                setSidebarMode('tree');
              }}
              title="File Tree Explorer"
            >
              📂 Tree
            </button>
            <button 
              className={`mode-tab ${sidebarMode === 'symbols' ? 'active' : ''}`}
              onClick={() => {
                if (sidebarMode === 'symbols') return;
                clearSearchResults();
                setIsSearching(false);
                setSidebarMode('symbols');
              }}
              title="AST Symbol Search"
            >
              🧩 Symbols
            </button>
            <button 
              className={`mode-tab ${sidebarMode === 'search' ? 'active' : ''}`}
              onClick={() => {
                if (sidebarMode === 'search') return;
                clearSearchResults();
                setIsSearching(false);
                setSidebarMode('search');
              }}
              title="Hybrid Semantic Search"
            >
              🔍 Semantic
            </button>
          </div>

          {/* Search Input Bar (when in Symbols or Search mode) */}
          {sidebarMode !== 'tree' && (
            <div className="search-bar-container">
              <div className="search-input-wrapper">
                <input 
                  type="text"
                  placeholder={sidebarMode === 'symbols' ? "Find functions, classes, routes..." : "Semantic code search (BM25 + vectors)..."}
                  value={searchQuery}
                  onChange={(e) => {
                    clearSearchResults();
                    setIsSearching(false);
                    setSearchQuery(e.target.value);
                  }}
                  className="search-input"
                  autoFocus
                />
                {searchQuery && (
                  <button
                    className="clear-btn"
                    onClick={() => {
                      clearSearchResults();
                      setIsSearching(false);
                      setSearchQuery('');
                    }}
                  >
                    ×
                  </button>
                )}
              </div>

              {sidebarMode === 'symbols' && (
                <div className="symbol-filter-row">
                  {['', 'function', 'method', 'class', 'route', 'type', 'section'].map(t => (
                    <button 
                      key={t}
                      className={`type-pill ${symbolTypeFilter === t ? 'active' : ''}`}
                      onClick={() => {
                        if (symbolTypeFilter === t) return;
                        clearSearchResults();
                        setIsSearching(false);
                        setSymbolTypeFilter(t);
                      }}
                    >
                      {t || 'all'}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Sidebar Content Area */}
          <div className="sidebar-content">
            {sidebarMode === 'tree' && (
              <div className="tree-container">
                <div className="tree-header">
                  <span>
                    {activeRepo ? activeRepo.name.toUpperCase() : 'ROOT'}
                    {treePath.length > 0 ? ` / ${treePath.map(p => p.name).join(' / ')}` : ''}
                  </span>
                  <span className="count-badge">{tree.length}</span>
                </div>
                <ul className="file-list">
                  {treePath.length > 0 && (
                    <li className="file-item" onClick={() => navigateUpTree()}>
                      <span className="file-icon">⬅️</span>
                      <span className="file-name">.. (up one level)</span>
                    </li>
                  )}
                  {isLoadingTree ? (
                    <li className="empty-item">Loading directory...</li>
                  ) : tree.length === 0 ? (
                    <li className="empty-item">No entries found</li>
                  ) : (
                    tree.map((item, idx) => {
                      const relPath = [...treePath.map(p => p.name), item.name].join('/');
                      return (
                        <li 
                          key={idx}
                          className={`file-item ${activeBlob?.path === relPath ? 'active' : ''}`}
                          onClick={() => {
                            if (item.type === 'tree') {
                              navigateIntoSubtree(item.name, item.object_id);
                            } else if (item.type === 'blob') {
                              setHighlightLine(null);
                              setActiveTab('code');
                              loadBlob(item.object_id, item.name, relPath);
                            }
                          }}
                        >
                          <span className="file-icon">{item.type === 'tree' ? '📁' : '📄'}</span>
                          <span className="file-name">{item.name}</span>
                        </li>
                      );
                    })
                  )}
                </ul>
              </div>
            )}

            {sidebarMode === 'symbols' && (
              <div className="results-container">
                {isSearching ? (
                  <div className="loading-state">Scanning AST symbol graphs...</div>
                ) : !searchQuery.trim() ? (
                  <div className="hint-state">Type a symbol name to query declarations across {activeRepo ? activeRepo.name : 'repos'}.</div>
                ) : symbolResults.length === 0 ? (
                  <div className="empty-item">No matching symbols found.</div>
                ) : (
                  <ul className="symbol-list">
                    {symbolResults.map((s) => (
                      <li key={s.id} className="symbol-item" onClick={() => handleSymbolClick(s)}>
                        <div className="symbol-header-row">
                          <span className={`sym-badge sym-${s.symbol_type}`}>
                            {s.symbol_type}
                          </span>
                          <span className="sym-name">{s.symbol_name}</span>
                          <span className="sym-lines">L{s.start_line}-{s.end_line}</span>
                        </div>
                        {s.signature && (
                          <div className="sym-signature">{s.signature}</div>
                        )}
                        <div className="sym-path">{s.file_path}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {sidebarMode === 'search' && (
              <div className="results-container">
                {isSearching ? (
                  <div className="loading-state">Computing hybrid reciprocal rank fusion...</div>
                ) : !searchQuery.trim() ? (
                  <div className="hint-state">Search code semantics, comments, and logic with hybrid BM25 + pgvector.</div>
                ) : searchResults.length === 0 ? (
                  <div className="empty-item">No matching blobs found.</div>
                ) : (
                  <ul className="search-result-list">
                    {searchResults.map((item) => (
                      <li key={item.id} className="search-item" onClick={() => handleSearchResultClick(item)}>
                        <div className="search-item-header">
                          <span className="result-name">{item.file_name || item.id.substring(0, 10)}</span>
                          {Number(item.dense_sim) > 0 ? (
                            <span className="result-score">
                              {(Number(item.dense_sim) * 100).toFixed(1)}% sem
                            </span>
                          ) : Number(item.similarity) > 0 && (
                            <span className="result-score">
                              score {Number(item.similarity).toFixed(3)}
                            </span>
                          )}
                        </div>
                        <div className="result-path">{item.file_path || item.project}</div>
                        {item.summary && (
                          <div className="result-snippet">{item.summary}</div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </aside>

        {/* Main Editor & Graph Pane */}
        <main className="main-content">
          {/* Main Pane Navigation Tabs */}
          <div className="main-tabs-header">
            <button 
              className={`main-tab ${activeTab === 'code' ? 'active' : ''}`}
              onClick={() => setActiveTab('code')}
            >
              📄 {activeBlob?.name || 'Code Viewer'}
            </button>
            <button 
              className={`main-tab ${activeTab === 'graph' ? 'active' : ''}`}
              onClick={() => setActiveTab('graph')}
            >
              🕸️ Dependency Graph {graphError ? '⚠️' : (graphData ? `(${(graphData.dependents?.length || 0) + (graphData.imports?.length || 0)})` : '')}
            </button>
            <button 
              className={`main-tab ${activeTab === 'symbols' ? 'active' : ''}`}
              onClick={() => setActiveTab('symbols')}
            >
              🧩 File Symbols {symbolsError ? '⚠️' : `(${fileSymbols.length})`}
            </button>
          </div>

          {/* Main Content Views */}
          <div className="main-tab-content">
            {activeTab === 'code' && (
              <div className="code-viewer-container">
                {activeBlob ? (
                  <div className="code-panel">
                    <div className="file-breadcrumbs">
                      <span className="bc-repo">{activeRepo?.name}</span>
                      <span className="bc-sep">/</span>
                      <span className="bc-path">{activeBlob.path || activeBlob.name}</span>
                      <span className="bc-meta">{activeBlob.size} bytes • SHA: {activeBlob.id.substring(0, 8)}</span>
                    </div>
                    {(activeBlob.content_drifted || activeBlob.content_source === 'summary') && (
                      <div
                        role="alert"
                        style={{
                          padding: '8px 16px',
                          fontSize: '0.78rem',
                          backgroundColor: activeBlob.content_drifted ? 'rgba(245, 158, 11, 0.14)' : 'rgba(59, 130, 246, 0.12)',
                          borderBottom: `1px solid ${activeBlob.content_drifted ? 'rgba(245, 158, 11, 0.4)' : 'rgba(59, 130, 246, 0.35)'}`,
                          color: activeBlob.content_drifted ? '#fcd34d' : '#93c5fd'
                        }}
                      >
                        {activeBlob.content_drifted
                          ? '⚠️ Content drift detected: the file on disk no longer matches the indexed SHA-1. Line numbers and extracted symbols may be stale until re-indexed.'
                          : 'ℹ️ Summary fallback: full source bytes are unavailable on disk; showing the indexed summary only.'}
                      </div>
                    )}
                    {activeBlob.is_binary ? (
                      <div className="binary-notice">{activeBlob.content}</div>
                    ) : (
                      <div className="code-editor-layout">
                        <div className="code-lines">
                          {activeBlob.content.split('\n').map((line, idx) => {
                            const lineNum = idx + 1;
                            const isTarget = highlightLine === lineNum;
                            return (
                              <div key={idx} className={`code-row ${isTarget ? 'highlight-row' : ''}`}>
                                <span className="line-num">{lineNum}</span>
                                <span className="line-text">{line || ' '}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="placeholder-state">
                    <div className="placeholder-icon">🗂️</div>
                    <div className="placeholder-title">Select a file to inspect AST and Code</div>
                    <div className="placeholder-desc">Browse files from the Tree Explorer or search symbols and code across repositories.</div>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'graph' && (
              <div className="graph-viewer-container">
                {graphError ? (
                  <div className="placeholder-state">
                    <div className="placeholder-icon">⚠️</div>
                    <div className="placeholder-title">Failed to Load Dependency Graph</div>
                    <div className="placeholder-desc">{graphError}</div>
                    {activeBlob && (
                      <button
                        className="type-pill active"
                        style={{ marginTop: '12px', padding: '6px 14px' }}
                        onClick={() => fetchBlobGraph(activeBlob.repoId || activeRepo?.id, activeBlob.path)}
                      >
                        Retry
                      </button>
                    )}
                  </div>
                ) : !graphData ? (
                  <div className="placeholder-state">
                    <div className="placeholder-icon">🕸️</div>
                    <div className="placeholder-title">No Dependency Graph Loaded</div>
                    <div className="placeholder-desc">Select a file to trace inbound callers and outbound imports.</div>
                  </div>
                ) : (
                  <div className="graph-panels-grid">
                    {/* Outbound Imports */}
                    <div className="graph-card">
                      <div className="graph-card-header">
                        <span>➡️ Outbound Imports</span>
                        <span className="card-badge">{graphData.imports?.length || 0}</span>
                      </div>
                      <div className="graph-card-body">
                        {!graphData.imports || graphData.imports.length === 0 ? (
                          <div className="empty-graph-note">No external imports found.</div>
                        ) : (
                          <ul className="graph-list">
                            {graphData.imports.map((imp, idx) => (
                              <li key={idx} className="graph-edge-item">
                                <span className="edge-target">{imp.target_path}</span>
                                {Array.isArray(imp.symbols) && imp.symbols.length > 0 && (
                                  <span className="edge-symbols">[{imp.symbols.join(', ')}]</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>

                    {/* Inbound Dependents */}
                    <div className="graph-card">
                      <div className="graph-card-header">
                        <span>⬅️ Inbound Callers</span>
                        <span className="card-badge">{graphData.dependents?.length || 0}</span>
                      </div>
                      <div className="graph-card-body">
                        {!graphData.dependents || graphData.dependents.length === 0 ? (
                          <div className="empty-graph-note">No files depend on this file yet.</div>
                        ) : (
                          <ul className="graph-list">
                            {graphData.dependents.map((dep, idx) => (
                              <li key={idx} className="graph-edge-item">
                                <span className="edge-target">{dep.source_path}</span>
                                {Array.isArray(dep.symbols) && dep.symbols.length > 0 && (
                                  <span className="edge-symbols">[{dep.symbols.join(', ')}]</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'symbols' && (
              <div className="file-symbols-container">
                {symbolsError ? (
                  <div className="placeholder-state">
                    <div className="placeholder-icon">⚠️</div>
                    <div className="placeholder-title">Failed to Load File Symbols</div>
                    <div className="placeholder-desc">{symbolsError}</div>
                    {activeBlob && (
                      <button
                        className="type-pill active"
                        style={{ marginTop: '12px', padding: '6px 14px' }}
                        onClick={() => fetchBlobSymbols(activeBlob.id, activeBlob.repoId || activeRepo?.id, activeBlob.path)}
                      >
                        Retry
                      </button>
                    )}
                  </div>
                ) : fileSymbols.length === 0 ? (
                  <div className="placeholder-state">
                    <div className="placeholder-icon">🧩</div>
                    <div className="placeholder-title">No Symbols Extracted</div>
                    <div className="placeholder-desc">No function, class, or route declarations detected in this file.</div>
                  </div>
                ) : (
                  <div className="file-symbols-table-wrapper">
                    <table className="symbols-table">
                      <thead>
                        <tr>
                          <th>Type</th>
                          <th>Symbol Name</th>
                          <th>Lines</th>
                          <th>Signature</th>
                        </tr>
                      </thead>
                      <tbody>
                        {fileSymbols.map(s => (
                          <tr 
                            key={s.id} 
                            onClick={() => {
                              setHighlightLine(s.start_line);
                              setActiveTab('code');
                            }}
                            className="clickable-symbol-row"
                          >
                            <td><span className={`sym-badge sym-${s.symbol_type}`}>{s.symbol_type}</span></td>
                            <td className="sym-cell-name">{s.symbol_name}</td>
                            <td className="sym-cell-lines">L{s.start_line}-{s.end_line}</td>
                            <td className="sym-cell-sig"><code>{s.signature || '-'}</code></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
