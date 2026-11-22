import { useState, useEffect, useMemo } from 'react';
import { apiGet } from '../lib/api';

export function IpoPanel() {
    const [ipos, setIpos] = useState([]);
    const [loading, setLoading] = useState(true);
    const [statusFilter, setStatusFilter] = useState('ALL'); // 'ALL' | 'OPEN' | 'UPCOMING' | 'CLOSED'

    useEffect(() => {
        const fetchIpos = async () => {
            try {
                setLoading(true);
                const res = await apiGet('/api/ipo');
                if (res.ok && Array.isArray(res.data)) {
                    setIpos(res.data);
                }
            } catch (err) {
                console.error('Failed to fetch IPO data', err);
            } finally {
                setLoading(false);
            }
        };
        void fetchIpos();
    }, []);

    const filteredIpos = useMemo(() => {
        if (statusFilter === 'ALL') return ipos;
        return ipos.filter((ipo) => ipo.status.toUpperCase() === statusFilter);
    }, [ipos, statusFilter]);

    const stats = useMemo(() => {
        return {
            openCount: ipos.filter(i => i.status === 'OPEN').length,
            upcomingCount: ipos.filter(i => i.status === 'UPCOMING').length,
            closedCount: ipos.filter(i => i.status === 'CLOSED').length
        };
    }, [ipos]);

    return (
        <section className="space-y-4">
            {/* Summary Header */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="panel p-3 flex items-center justify-between border-emerald-500/30">
                    <div>
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Open for Bidding</div>
                        <div className="text-xl font-bold text-emerald-400 mt-0.5">{stats.openCount} IPOs Active</div>
                    </div>
                    <span className="badge bg-emerald-500/20 text-emerald-300">Live</span>
                </div>
                <div className="panel p-3 flex items-center justify-between border-cyan-500/30">
                    <div>
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Upcoming Issues</div>
                        <div className="text-xl font-bold text-cyan-400 mt-0.5">{stats.upcomingCount} Scheduled</div>
                    </div>
                    <span className="badge bg-cyan-500/20 text-cyan-300">Soon</span>
                </div>
                <div className="panel p-3 flex items-center justify-between border-slate-700">
                    <div>
                        <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Recently Closed</div>
                        <div className="text-xl font-bold text-slate-200 mt-0.5">{stats.closedCount} Listed</div>
                    </div>
                    <span className="badge bg-slate-800 text-slate-300">Archived</span>
                </div>
            </div>

            {/* Filter Bar */}
            <div className="panel flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="flex gap-2">
                    {['ALL', 'OPEN', 'UPCOMING', 'CLOSED'].map((filter) => (
                        <button
                            key={filter}
                            onClick={() => setStatusFilter(filter)}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                                statusFilter === filter
                                    ? 'bg-cyan-500 text-slate-950 font-bold'
                                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                        >
                            {filter === 'ALL' ? 'All IPOs' : filter}
                        </button>
                    ))}
                </div>
                <div className="text-xs text-slate-400">
                    Showing <strong className="text-slate-200">{filteredIpos.length}</strong> issues
                </div>
            </div>

            {/* IPO Cards Grid */}
            {loading ? (
                <div className="panel text-center py-12 text-sm text-slate-400">Loading IPO intelligence...</div>
            ) : filteredIpos.length === 0 ? (
                <div className="panel text-center py-12 text-sm text-slate-400">No IPOs found in this category.</div>
            ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {filteredIpos.map((ipo) => (
                        <div key={ipo.id} className="panel space-y-3 border border-slate-800 hover:border-slate-700 transition-colors">
                            {/* Card Header */}
                            <div className="flex items-start justify-between gap-2">
                                <div>
                                    <div className="flex items-center gap-2">
                                        <h3 className="font-bold text-slate-100 text-base">{ipo.name}</h3>
                                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                                            ipo.category === 'Mainboard' ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30' : 'bg-purple-500/20 text-purple-300 border border-purple-500/30'
                                        }`}>
                                            {ipo.category}
                                        </span>
                                    </div>
                                    <p className="text-xs text-slate-400 mt-1 line-clamp-2">{ipo.description}</p>
                                </div>
                                <span className={`badge shrink-0 ${
                                    ipo.status === 'OPEN'
                                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                        : ipo.status === 'UPCOMING'
                                        ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                                        : 'bg-slate-800 text-slate-400'
                                }`}>
                                    {ipo.status}
                                </span>
                            </div>

                            {/* Key Stats Grid */}
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                                <div className="rounded bg-slate-950/70 p-2 border border-slate-800/80">
                                    <div className="text-[10px] text-slate-400">Price Band</div>
                                    <div className="font-semibold text-slate-200">{ipo.priceRange}</div>
                                </div>
                                <div className="rounded bg-slate-950/70 p-2 border border-slate-800/80">
                                    <div className="text-[10px] text-slate-400">Min Investment</div>
                                    <div className="font-semibold text-cyan-300">₹{ipo.minInvestment.toLocaleString('en-IN')}</div>
                                </div>
                                <div className="rounded bg-slate-950/70 p-2 border border-slate-800/80">
                                    <div className="text-[10px] text-slate-400">Lot Size</div>
                                    <div className="font-semibold text-slate-200">{ipo.lotSize} shares</div>
                                </div>
                                <div className="rounded bg-slate-950/70 p-2 border border-slate-800/80">
                                    <div className="text-[10px] text-slate-400">Issue Size</div>
                                    <div className="font-semibold text-slate-200">{ipo.issueSize}</div>
                                </div>
                            </div>

                            {/* Dates Timeline */}
                            <div className="flex flex-wrap items-center justify-between text-xs text-slate-400 border-t border-slate-800/80 pt-2.5">
                                <div>
                                    <span className="text-slate-500">Bidding:</span>{' '}
                                    <strong className="text-slate-300">{ipo.openDate}</strong> to{' '}
                                    <strong className="text-slate-300">{ipo.closeDate}</strong>
                                </div>
                                <div>
                                    <span className="text-slate-500">Listing:</span>{' '}
                                    <strong className="text-slate-200">{ipo.listingDate}</strong>
                                </div>
                            </div>

                            {/* Subscription & GMP Footer */}
                            <div className="flex items-center justify-between rounded-lg bg-slate-950/60 px-3 py-2 text-xs border border-slate-800/60">
                                <div className="flex items-center gap-1.5">
                                    <span className="text-slate-400">Total Subscription:</span>
                                    <strong className="text-emerald-400">{ipo.subscription}</strong>
                                </div>
                                <div className="flex items-center gap-1.5">
                                    <span className="text-slate-400">GMP:</span>
                                    <strong className="text-cyan-300 font-semibold">{ipo.gmp}</strong>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
}

