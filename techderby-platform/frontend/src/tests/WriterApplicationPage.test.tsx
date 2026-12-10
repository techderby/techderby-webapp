import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WriterApplicationPage from '../pages/dashboard/WriterApplicationPage';
import { apiClient } from '../lib/api';

const auth = vi.hoisted(() => ({ user: { id: 7, memberRole: 'member' }, refreshUser: vi.fn() }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../lib/api', () => ({ apiClient: { getWriterApplication: vi.fn(), activateWriterAccess: vi.fn() } }));

function renderPage() {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <WriterApplicationPage />
  </QueryClientProvider>);
}

describe('writer access activation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user.memberRole = 'member';
    vi.mocked(apiClient.getWriterApplication).mockResolvedValue({ data: { data: { id: 12, status: 'approved' } } } as never);
    vi.mocked(apiClient.activateWriterAccess).mockResolvedValue({ data: { memberRole: 'editor' } } as never);
    auth.refreshUser.mockImplementation(async () => {
      auth.user = { id: 7, memberRole: 'editor' };
      return auth.user;
    });
  });

  it('repairs access before refreshing the profile and shows the writer workspace', async () => {
    const view = renderPage();
    await waitFor(() => expect(auth.refreshUser).toHaveBeenCalledTimes(1));
    // The mocked auth object needs an explicit render to simulate its provider notification.
    view.rerender(<QueryClientProvider client={new QueryClient()}><WriterApplicationPage /></QueryClientProvider>);
    expect(await screen.findByText('Writer access active')).toBeInTheDocument();
    expect(apiClient.activateWriterAccess).toHaveBeenCalledTimes(1);
    expect(vi.mocked(apiClient.activateWriterAccess).mock.invocationCallOrder[0]).toBeLessThan(auth.refreshUser.mock.invocationCallOrder[0]);
  });

  it('allows retry after a failed activation', async () => {
    vi.mocked(apiClient.activateWriterAccess).mockRejectedValueOnce(new Error('Unavailable'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not refresh your access');
    expect(auth.refreshUser).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Retry access refresh' }));
    expect(await screen.findByText('Writer access active')).toBeInTheDocument();
  });

  it('reports a profile that still has member access instead of silently succeeding', async () => {
    auth.refreshUser.mockResolvedValue({ id: 7, memberRole: 'member' });
    renderPage();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(auth.refreshUser).toHaveBeenCalledTimes(1));
  });

  it('does not activate pending applications', async () => {
    vi.mocked(apiClient.getWriterApplication).mockResolvedValue({ data: { data: { id: 12, status: 'pending' } } } as never);
    renderPage();
    expect(await screen.findByText('Application under review')).toBeInTheDocument();
    expect(apiClient.activateWriterAccess).not.toHaveBeenCalled();
  });
});
