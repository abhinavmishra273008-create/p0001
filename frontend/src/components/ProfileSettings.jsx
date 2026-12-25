import { useEffect, useState } from 'react';
import { apiGet, apiPost } from '../lib/api';

export function ProfileSettings({ onBalanceSaved = null }) {
    const [oldPassword, setOldPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [success, setSuccess] = useState('');
    const [dashboardType, setDashboardType] = useState('');
    const [accountStatus, setAccountStatus] = useState('');
    const [sessionDuration, setSessionDuration] = useState('');
    const [paperCoins, setPaperCoins] = useState(10000);
    const [paperLoading, setPaperLoading] = useState(false);

    useEffect(() => {
        const fetchData = async () => {
            setLoading(true);
            try {
                const response = await apiGet('/api/profile');
                const { dashboardType, accountStatus, sessionDuration } = response.data;
                setDashboardType(dashboardType);
                setAccountStatus(accountStatus);
                setSessionDuration(sessionDuration);
            } catch (err) {
                setError(err instanceof Error ? err.message : 'Failed to fetch profile data');
            } finally {
                setLoading(false);
            }
        };

        fetchData();
    }, []);

    useEffect(() => {
        void apiGet('/api/paper/settings')
            .then((result) => setPaperCoins(Number(result.startingCoins || 10000)))
            .catch(() => {});
    }, []);

    const handleChangePassword = async (e) => {
        e.preventDefault();
        setError('');
        setSuccess('');

        if (!oldPassword.trim()) {
            setError('Current password is required');
            return;
        }

        if (!newPassword.trim()) {
            setError('New password is required');
            return;
        }

        if (newPassword.length < 8) {
            setError('New password must be at least 8 characters');
            return;
        }

        if (newPassword !== confirmPassword) {
            setError('New password and confirm password do not match');
            return;
        }

        if (oldPassword === newPassword) {
            setError('New password must be different from current password');
            return;
        }

        setLoading(true);
        try {
            await apiPost('/api/profile/change-password', {
                oldPassword,
                newPassword
            });
            setSuccess('Password changed successfully!');
            setOldPassword('');
            setNewPassword('');
            setConfirmPassword('');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to change password');
        } finally {
            setLoading(false);
        }
    };

    const handleSavePaperCoins = async (event) => {
        event.preventDefault();
        setError('');
        setSuccess('');
        const amount = Number(paperCoins);
        if (!Number.isFinite(amount) || amount <= 0) {
            setError('Paper trading amount must be greater than zero');
            return;
        }
        setPaperLoading(true);
        try {
            const result = await apiPost('/api/paper/settings', { startingCoins: amount });
            setPaperCoins(Number(result.startingCoins));
            await onBalanceSaved?.();
            setSuccess(`Paper trading balance updated to ₹${amount.toLocaleString('en-IN')}`);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to update paper trading balance');
        } finally {
            setPaperLoading(false);
        }
    };

    return (
        <div className="w-full max-w-2xl mx-auto p-6">
            <div className="bg-white rounded-lg shadow-md">
                <div className="border-b border-gray-200 px-6 py-4">
                    <h2 className="text-2xl font-bold text-gray-900">Profile Settings</h2>
                    <p className="text-gray-600 text-sm mt-1">Manage your dashboard account settings</p>
                </div>

                <div className="p-6">
                    {/* Change Password Section */}
                    <div className="mb-8">
                        <h3 className="text-lg font-semibold text-gray-900 mb-4">Change Dashboard Password</h3>

                        {error && (
                            <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-lg">
                                <p className="text-red-800 text-sm font-medium">{error}</p>
                            </div>
                        )}

                        {success && (
                            <div className="mb-4 p-4 bg-green-50 border border-green-200 rounded-lg">
                                <p className="text-green-800 text-sm font-medium">{success}</p>
                            </div>
                        )}

                        <form onSubmit={handleChangePassword} className="space-y-4">
                            {/* Current Password */}
                            <div>
                                <label htmlFor="oldPassword" className="block text-sm font-medium text-gray-700 mb-2">
                                    Current Password
                                </label>
                                <input
                                    type="password"
                                    id="oldPassword"
                                    value={oldPassword}
                                    onChange={(e) => setOldPassword(e.target.value)}
                                    placeholder="Enter your current password"
                                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none transition"
                                    disabled={loading}
                                />
                                <p className="text-gray-500 text-xs mt-1">Your current dashboard password</p>
                            </div>

                            {/* New Password */}
                            <div>
                                <label htmlFor="newPassword" className="block text-sm font-medium text-gray-700 mb-2">
                                    New Password
                                </label>
                                <input
                                    type="password"
                                    id="newPassword"
                                    value={newPassword}
                                    onChange={(e) => setNewPassword(e.target.value)}
                                    placeholder="Enter new password (min 8 characters)"
                                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none transition"
                                    disabled={loading}
                                />
                                <p className="text-gray-500 text-xs mt-1">Must be at least 8 characters</p>
                            </div>

                            {/* Confirm Password */}
                            <div>
                                <label htmlFor="confirmPassword" className="block text-sm font-medium text-gray-700 mb-2">
                                    Confirm New Password
                                </label>
                                <input
                                    type="password"
                                    id="confirmPassword"
                                    value={confirmPassword}
                                    onChange={(e) => setConfirmPassword(e.target.value)}
                                    placeholder="Confirm new password"
                                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none transition"
                                    disabled={loading}
                                />
                                <p className="text-gray-500 text-xs mt-1">Must match new password above</p>
                            </div>

                            {/* Password Requirements */}
                            <div className="mt-4 p-4 bg-blue-50 border border-blue-200 rounded-lg">
                                <p className="text-blue-900 text-sm font-medium mb-2">Password Requirements:</p>
                                <ul className="text-blue-800 text-xs space-y-1">
                                    <li>✓ Minimum 8 characters</li>
                                    <li>✓ Different from current password</li>
                                    <li>✓ Both fields must match</li>
                                </ul>
                            </div>

                            {/* Submit Button */}
                            <div className="flex gap-3 pt-4">
                                <button
                                    type="submit"
                                    disabled={loading}
                                    className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-400 text-white font-medium py-2 px-4 rounded-lg transition"
                                >
                                    {loading ? 'Updating...' : 'Update Password'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setOldPassword('');
                                        setNewPassword('');
                                        setConfirmPassword('');
                                        setError('');
                                        setSuccess('');
                                    }}
                                    disabled={loading}
                                    className="flex-1 bg-gray-200 hover:bg-gray-300 disabled:bg-gray-300 text-gray-800 font-medium py-2 px-4 rounded-lg transition"
                                >
                                    Clear
                                </button>
                            </div>
                        </form>
                    </div>

                    {/* Paper Trading Balance Section */}
                    <div className="mb-8">
                        <h3 className="text-lg font-semibold text-gray-900 mb-2">Paper Trading Balance</h3>
                        <p className="text-gray-600 text-sm mb-4">Set the starting virtual balance. Saving resets paper positions and trades to this amount.</p>
                        <form onSubmit={handleSavePaperCoins} className="flex flex-col gap-3 sm:flex-row">
                            <div className="flex-1">
                                <label htmlFor="paperCoins" className="block text-sm font-medium text-gray-700 mb-2">Starting Balance (₹)</label>
                                <input
                                    type="number"
                                    id="paperCoins"
                                    min="1"
                                    step="0.01"
                                    value={paperCoins}
                                    onChange={(event) => setPaperCoins(event.target.value)}
                                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent outline-none transition"
                                    disabled={paperLoading}
                                />
                            </div>
                            <button
                                type="submit"
                                disabled={paperLoading}
                                className="sm:self-end bg-amber-500 hover:bg-amber-600 disabled:bg-gray-400 text-slate-950 font-medium py-2 px-5 rounded-lg transition"
                            >
                                {paperLoading ? 'Saving...' : 'Save Paper Balance'}
                            </button>
                        </form>
                    </div>

                    {/* Additional Info */}
                    <div className="border-t border-gray-200 pt-6">
                        <h3 className="text-lg font-semibold text-gray-900 mb-4">Account Information</h3>
                        <div className="bg-gray-50 rounded-lg p-4 space-y-3">
                            <div className="flex justify-between items-center">
                                <span className="text-gray-600 text-sm">Dashboard Type:</span>
                                <span className="text-gray-900 font-medium text-sm">{dashboardType}</span>
                            </div>
                            <div className="flex justify-between items-center">
                                <span className="text-gray-600 text-sm">Account Status:</span>
                                <span className="text-green-600 font-medium text-sm">{accountStatus}</span>
                            </div>
                            <div className="flex justify-between items-center">
                                <span className="text-gray-600 text-sm">Session Duration:</span>
                                <span className="text-gray-900 font-medium text-sm">{sessionDuration}</span>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
