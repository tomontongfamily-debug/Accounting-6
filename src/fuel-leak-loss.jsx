import {fuelLeakPriceOptions, isPumpOut, pumpMeterLiters, pumpSaleLiters, validateFuelLeakLosses} from './fuel-leak-loss.js';

const liters = value => Number(value || 0).toLocaleString('en-PH', {minimumFractionDigits: 2, maximumFractionDigits: 2});

export function FuelLeakLoss({report, onChange, pumpOut = false}) {
  const entries = report.fuelLeakLosses || [];
  const rows = entries.filter(row => isPumpOut(row) === pumpOut);
  const editable = Boolean(onChange) && !report.confirmed;
  const title = pumpOut ? 'Pump Out' : 'Fuel Leak Loss';
  const validation = editable ? validateFuelLeakLosses(report) : '';
  const error = validation && (validation.includes('Pump Out') === pumpOut) ? validation : '';
  const patch = (id, changes) => onChange(entries.map(row => row.id === id ? {...row, ...changes} : row));
  if (!editable && !rows.length) return null;
  return <section aria-label={title} className="section">
    <h3>{title}</h3>
    <p>{pumpOut ? 'Use this for fuel metered through a pump nozzle and sent back to the tanker. Enter it once here. The liters come off paid sales and count once as fuel leaving the tank.' : 'Enter only the liters actually lost. Pump-metered loss is excluded from paid sales; tank or piping loss outside the pump meter reduces tank inventory. Opening and closing readings stay unchanged.'}</p>
    {rows.length > 0 && <div className="table-wrap"><table><thead><tr><th>Product</th><th>{pumpOut ? 'Pump nozzle' : 'Loss source'}</th><th>{pumpOut ? 'Pump Out (L)' : 'Leak loss (L)'}</th><th>Selling price / L</th><th>Explanation</th>{editable && <th>Action</th>}</tr></thead>
      <tbody>{rows.map(row => {
        const pump = report.pumpRows.find(pump => pump.id === row.pumpRowId);
        const prices = fuelLeakPriceOptions(report, row.product);
        return <tr key={row.id}>
          <td>{editable ? <select aria-label={pumpOut ? 'Pump Out product' : 'Leak loss product'} value={row.product} onChange={event => patch(row.id, {product: event.target.value, pumpRowId: '', ...(pumpOut ? {liters: '', pricePerLiter: ''} : {})})}>{report.tankRows.map(tank => <option key={tank.id} value={tank.product}>{tank.product}</option>)}</select> : row.product}</td>
          <td>{editable ? <select aria-label={pumpOut ? 'Pump Out nozzle' : 'Leak loss source'} value={row.pumpRowId || ''} onChange={event => patch(row.id, {pumpRowId: event.target.value, ...(pumpOut ? {liters: '', pricePerLiter: ''} : {})})}><option value="">{pumpOut ? 'Select nozzle' : 'Tank / piping — outside pump meter'}</option>{report.pumpRows.filter(pump => pump.product === row.product).map(pump => <option key={pump.id} value={pump.id}>{pump.pump} · {pump.nozzle} — metered</option>)}</select> : pump ? `${pump.pump} · ${pump.nozzle} (metered)` : 'Tank / piping (outside pump meter)'}</td>
          <td>{editable ? <input aria-label={pumpOut ? 'Pump Out liters' : 'Fuel leak loss liters'} disabled={pumpOut && (!pump || (prices.length > 1 && !row.pricePerLiter))} type="number" min="0" max={pump?pumpMeterLiters(pump):undefined} step="0.01" value={row.liters} onChange={event => patch(row.id, {liters: event.target.value})} /> : <b>{liters(row.liters)} L</b>}{pump&&<small>Metered: {liters(pumpMeterLiters(pump))} L</small>}</td>
          <td>{!pump ? '—' : editable && prices.length > 1 ? <select aria-label={pumpOut ? 'Selling price at Pump Out' : 'Selling price at leak loss'} value={row.pricePerLiter || ''} onChange={event => patch(row.id, {pricePerLiter: event.target.value})}><option value="">Select price</option>{prices.map(price => <option key={price} value={price}>{price.toFixed(2)}</option>)}</select> : Number(prices.length === 1 ? prices[0] : row.pricePerLiter || 0).toFixed(2)}</td>
          <td>{editable ? <input aria-label={pumpOut ? 'Pump Out explanation' : 'Fuel leak loss explanation'} value={row.notes || ''} maxLength={500} onChange={event => patch(row.id, {notes: event.target.value})} /> : row.notes}</td>
          {editable && <td><button type="button" className="secondary" onClick={() => onChange(entries.filter(loss => loss.id !== row.id))}>Remove {pumpOut ? 'Pump Out' : 'loss'}</button></td>}
        </tr>;
    })}</tbody></table></div>}
    {!pumpOut && !rows.length && <p>No fuel leak loss recorded.</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    {editable && <button type="button" className="secondary" onClick={() => onChange([...entries, {id: crypto.randomUUID(), product: 'Regular', pumpRowId: '', liters: '', notes: '', ...(pumpOut ? {kind: 'pumpOut'} : {})}])}>Add {title}</button>}
    {rows.filter(row => row.pumpRowId).map(row => {
      const pump = report.pumpRows.find(pump => pump.id === row.pumpRowId);
      return pump && <p key={row.id}>{pump.pump} · {pump.nozzle}: <b>{liters(pumpSaleLiters(report, pump))} L</b> of paid sales.</p>;
    })}
  </section>;
}
